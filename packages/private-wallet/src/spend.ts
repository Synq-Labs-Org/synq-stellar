/** Builds what the pool is called with, and checks it before it leaves the device. */
import { ed25519 } from "@noble/curves/ed25519";
import { Refusal } from "@sync-stellar/domain";
import { randomBytes, toHex, U64_MAX, type Hex32 } from "./bytes.ts";
import type { PrivateProver, ProverInput } from "./prover.ts";
import type { ReceivingKey } from "./receiving.ts";
import { KIND, sealNote, type Kind } from "./sealed.ts";
import type { WalletSecrets } from "./secrets.ts";
import type { Expected, OwnNote, Pending, WalletState } from "./state.ts";
import { extOf, openExitDigest, type OpenExit, type Side, type Spend } from "./xdr.ts";

export interface PoolTarget { passphrase: string; pool: string; verifyingKey: Uint8Array }
export interface Wallet { prover: PrivateProver; secrets: WalletSecrets; target: PoolTarget }

export interface Output {
  to: ReceivingKey;
  amount: bigint;
  kind: Kind;
  /** Only when the receiver chose it (a swap). Otherwise it is made from the payer's own secret. */
  rho?: Hex32;
  memo?: Uint8Array;
}

export interface SpendPlan {
  asset: number;
  inputs: readonly OwnNote[];
  outputs: [Output, Output];
  pubOut?: bigint;
  recipient?: string | null;
  relayer?: string | null;
  fee?: bigint;
  deadline: number;
  requireLeaf?: Hex32 | null;
  /** 16 bytes; the same one seals the same notes again. */
  paymentId?: Uint8Array;
}

export interface BuiltSpend {
  spend: Spend;
  /** Give both to markPending before sending. */
  pending: Pending;
  expected: Expected[];
}

export async function ownReceivingKey({ prover, secrets }: Pick<Wallet, "prover" | "secrets">): Promise<ReceivingKey> {
  return { owner: (await prover.derive(secrets.forProver())).owner, viewPublic: secrets.viewPublic() };
}

export async function buildSpend(wallet: Wallet, state: WalletState, plan: SpendPlan): Promise<BuiltSpend> {
  const { prover, secrets, target } = wallet;
  const { asset, inputs, outputs, deadline } = plan;
  const pubOut = plan.pubOut ?? 0n;
  const fee = plan.fee ?? 0n;
  const recipient = plan.recipient ?? null;
  const relayer = plan.relayer ?? null;
  const paymentId = plan.paymentId ?? randomBytes(16);
  if (state.pool !== target.pool || state.network !== target.passphrase || !state.root) throw new Refusal("NOT_SYNCED");
  if (inputs.length < 1 || inputs.length > 2 || new Set(inputs.map((n) => n.position)).size !== inputs.length) throw new Refusal("INPUTS_BAD");
  if (inputs.some((n) => n.asset !== asset || n.spent)) throw new Refusal("INPUTS_BAD");
  if (outputs.some((o) => o.amount < 0n || o.amount > U64_MAX) || pubOut < 0n || pubOut > U64_MAX) throw new Refusal("AMOUNT_BAD");
  if (inputs.reduce((n, i) => n + i.amount, 0n) !== outputs[0].amount + outputs[1].amount + pubOut) throw new Refusal("SUMS_DIFFER");
  if (fee < 0n || fee > pubOut || (fee > 0n && !relayer) || (pubOut > fee && !recipient)) throw new Refusal("PAYOUT_BAD");

  const me = await prover.derive(secrets.forProver());
  const viewPublic = secrets.viewPublic();
  const id = toHex(paymentId);
  const commitments: Hex32[] = [];
  const made: { amount: string; oc: Hex32 }[] = [];
  const sealed: Uint8Array[] = [];
  const expected: Expected[] = [];
  for (const [index, output] of outputs.entries()) {
    const rho = output.rho ?? secrets.noteRandom(paymentId, index);
    const oc = await prover.oc(output.to.owner, rho);
    commitments.push(await prover.leaf(asset, output.amount.toString(), oc));
    made.push({ amount: output.amount.toString(), oc });
    sealed.push(sealNote({ kind: output.kind, asset, amount: output.amount, rho, sender: me.owner, paymentId, memo: output.memo ?? new Uint8Array(0) }, output.to.viewPublic));
    if (output.to.owner === me.owner && toHex(output.to.viewPublic) === toHex(viewPublic) && output.amount > 0n) {
      expected.push({ paymentId: id, asset, amount: output.amount, rho, kind: output.kind });
    }
  }
  const side: Side = { recipient, relayer, fee, deadline, sealed: sealed as [Uint8Array, Uint8Array], requireLeaf: plan.requireLeaf ?? null };

  const proverInputs: ProverInput[] = [];
  const nullifiers: Hex32[] = [];
  for (const note of inputs) {
    if (await prover.leaf(asset, note.amount.toString(), await prover.oc(me.owner, note.rho)) !== state.leaves[note.position]) {
      throw new Refusal("NOTE_NOT_IN_LEDGER", { position: String(note.position) });
    }
    proverInputs.push({ amount: note.amount.toString(), rho: note.rho, position: note.position, path: await prover.path(state.leaves, note.position) });
    nullifiers.push(await prover.nullifier(me.nk, note.rho, note.position));
  }
  const ext = extOf(target.passphrase, target.pool, side);
  const pubAsset = pubOut > 0n ? asset : 0;
  const proved = await prover.spend({
    ...secrets.forProver(), asset, inputs: [proverInputs[0] ?? null, proverInputs[1] ?? null],
    outputs: made as [{ amount: string; oc: Hex32 }, { amount: string; oc: Hex32 }],
    pubOut: pubOut.toString(), pubAsset, root: state.root, ext,
  });
  const spend: Spend = { proof: proved.proof, inputs: proved.inputs, side };
  await checkSpend(wallet, spend, { root: state.root, nullifiers, commitments, pubOut, pubAsset });
  return { spend, pending: { paymentId: id, nullifiers, deadline }, expected };
}

/** The proof must say exactly what was asked for and verify against the pool's key. */
export async function checkSpend(
  { prover, target }: Pick<Wallet, "prover" | "target">, spend: Spend,
  want: { root: Hex32; nullifiers: readonly Hex32[]; commitments: readonly Hex32[]; pubOut: bigint; pubAsset: number },
): Promise<void> {
  const [root, nf1, nf2, cm1, cm2, pubOut, pubAsset, extra] = spend.inputs;
  const number = (hex: string | undefined) => hex === undefined ? -1n : BigInt(`0x${hex}`);
  const real = [nf1, nf2].slice(0, want.nullifiers.length);
  if (extra !== undefined || root !== want.root || nf1 === nf2 || real.some((nf, i) => nf !== want.nullifiers[i])
    || cm1 !== want.commitments[0] || cm2 !== want.commitments[1]
    || number(pubOut) !== want.pubOut || number(pubAsset) !== BigInt(want.pubAsset)) throw new Refusal("PROOF_NOT_AS_ASKED");
  if (!await prover.verify(target.verifyingKey, spend.proof, [...spend.inputs, extOf(target.passphrase, target.pool, spend.side)])) {
    throw new Refusal("PROOF_INVALID");
  }
}

/** A private payment. With a fee the fee and the asset are public; without, neither shows. */
export async function buildPayment(wallet: Wallet, state: WalletState, pay: {
  to: ReceivingKey; asset: number; amount: bigint; inputs: readonly OwnNote[]; deadline: number;
  relayer?: string | null; fee?: bigint; memo?: Uint8Array; paymentId?: Uint8Array;
}): Promise<BuiltSpend> {
  const fee = pay.fee ?? 0n;
  const change = pay.inputs.reduce((n, i) => n + i.amount, 0n) - pay.amount - fee;
  if (pay.amount <= 0n || change < 0n) throw new Refusal("AMOUNT_BAD");
  return buildSpend(wallet, state, {
    asset: pay.asset, inputs: pay.inputs, deadline: pay.deadline, pubOut: fee, fee, relayer: pay.relayer ?? null,
    ...(pay.paymentId && { paymentId: pay.paymentId }),
    outputs: [
      { to: pay.to, amount: pay.amount, kind: KIND.payment, ...(pay.memo && { memo: pay.memo }) },
      { to: await ownReceivingKey(wallet), amount: change, kind: KIND.change },
    ],
  });
}

/** `amount` reaches `recipient`; the fee, if any, is on top of it. */
export async function buildTakeOut(wallet: Wallet, state: WalletState, out: {
  asset: number; amount: bigint; recipient: string; inputs: readonly OwnNote[]; deadline: number;
  relayer?: string | null; fee?: bigint; paymentId?: Uint8Array;
}): Promise<BuiltSpend> {
  const fee = out.fee ?? 0n;
  const change = out.inputs.reduce((n, i) => n + i.amount, 0n) - out.amount - fee;
  if (out.amount <= 0n || change < 0n) throw new Refusal("AMOUNT_BAD");
  const me = await ownReceivingKey(wallet);
  return buildSpend(wallet, state, {
    asset: out.asset, inputs: out.inputs, deadline: out.deadline, pubOut: out.amount + fee, fee,
    recipient: out.recipient, relayer: out.relayer ?? null, ...(out.paymentId && { paymentId: out.paymentId }),
    outputs: [{ to: me, amount: change, kind: KIND.change }, { to: me, amount: 0n, kind: KIND.change }],
  });
}

/** Two notes into one, all of it to oneself. */
export async function buildMerge(wallet: Wallet, state: WalletState, merge: { inputs: readonly [OwnNote, OwnNote]; deadline: number; paymentId?: Uint8Array }): Promise<BuiltSpend> {
  const me = await ownReceivingKey(wallet);
  const sum = merge.inputs[0].amount + merge.inputs[1].amount;
  return buildSpend(wallet, state, {
    asset: merge.inputs[0].asset, inputs: merge.inputs, deadline: merge.deadline, ...(merge.paymentId && { paymentId: merge.paymentId }),
    outputs: [{ to: me, amount: sum, kind: KIND.merge }, { to: me, amount: 0n, kind: KIND.change }],
  });
}

/** The arguments of pay_in after `from`. Add `expected` to the state before sending. */
export async function buildPayIn(wallet: Wallet, payIn: { asset: number; amount: bigint; to?: ReceivingKey; paymentId?: Uint8Array }) {
  const { prover, secrets } = wallet;
  const me = await ownReceivingKey(wallet);
  const to = payIn.to ?? me;
  if (payIn.amount <= 0n || payIn.amount > U64_MAX) throw new Refusal("AMOUNT_BAD");
  const paymentId = payIn.paymentId ?? randomBytes(16);
  const rho = secrets.noteRandom(paymentId, 0);
  const oc = await prover.oc(to.owner, rho);
  const sealed = sealNote({ kind: KIND.payIn, asset: payIn.asset, amount: payIn.amount, rho, sender: me.owner, paymentId, memo: new Uint8Array(0) }, to.viewPublic);
  const expected: Expected[] = to.owner === me.owner ? [{ paymentId: toHex(paymentId), asset: payIn.asset, amount: payIn.amount, rho, kind: KIND.payIn }] : [];
  return { asset: payIn.asset, amount: payIn.amount, oc, sealed, expected, leaf: await prover.leaf(payIn.asset, payIn.amount.toString(), oc) };
}

export interface BuiltOpenExit extends OpenExit {
  path: Hex32[];
  nk: Hex32;
  pkHash: Hex32;
  exitPk: Uint8Array;
  signature: Uint8Array;
}

/**
 * The way out with no proof. The whole note goes to `to`; anybody may send it. It carries no deadline, but the pool takes it
 * only while it still knows the state it was made from (its last 128): after that it has to be made again. It publishes
 * `nk`, so afterwards whoever knows the random number of another note of this wallet can see when that note is spent:
 * take everything out, or move the rest to a new code.
 */
export async function buildOpenExit(wallet: Wallet, state: WalletState, note: OwnNote, to: string): Promise<BuiltOpenExit> {
  const { prover, secrets, target } = wallet;
  if (state.pool !== target.pool || state.network !== target.passphrase || !state.root) throw new Refusal("NOT_SYNCED");
  if (note.spent) throw new Refusal("NOTE_SPENT");
  const me = await prover.derive(secrets.forProver());
  if (await prover.leaf(note.asset, note.amount.toString(), await prover.oc(me.owner, note.rho)) !== state.leaves[note.position]) {
    throw new Refusal("NOTE_NOT_IN_LEDGER", { position: String(note.position) });
  }
  const exit: OpenExit = { asset: note.asset, amount: note.amount, rho: note.rho, position: note.position, to };
  const digest = openExitDigest(target.passphrase, target.pool, exit);
  const signature = secrets.signExit(digest);
  const exitPk = secrets.exitPublic();
  if (!ed25519.verify(signature, digest, exitPk)) throw new Refusal("SIGNATURE_BAD");
  return { ...exit, path: await prover.path(state.leaves, note.position), nk: me.nk, pkHash: me.pkHash, exitPk, signature };
}

