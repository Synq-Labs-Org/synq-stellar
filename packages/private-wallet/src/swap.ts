/**
 * A private swap with a counterparty. Each side spends its own notes and demands, by its leaf, the note the other side
 * makes for it; the pool takes both or neither. The asker chooses the random number of the note they will get, the
 * counterparty the random number of theirs, so both leaves are known before either proof is made.
 */
import { Refusal } from "@sync-stellar/domain";
import { hex32, isField, randomBytes, reduce, type Hex32 } from "./bytes.ts";
import type { ReceivingKey } from "./receiving.ts";
import { KIND, openNote } from "./sealed.ts";
import { buildSpend, ownReceivingKey, type BuiltSpend, type Wallet } from "./spend.ts";
import type { OwnNote, WalletState } from "./state.ts";
import { extOf, type Spend } from "./xdr.ts";

export interface SwapAsk {
  giveAsset: number;
  giveAmount: bigint;
  getAsset: number;
  getAmount: bigint;
  /** Where the asker receives. */
  to: ReceivingKey;
  /** The random number of the note the asker is to get. */
  rho: Hex32;
  paymentId: Uint8Array;
}

export interface SwapQuote {
  to: ReceivingKey;
  /** The random number of the note the counterparty is to get. */
  rho: Hex32;
  side: Spend;
}

export async function askSwap(wallet: Wallet, trade: { giveAsset: number; giveAmount: bigint; getAsset: number; getAmount: bigint; paymentId?: Uint8Array }): Promise<SwapAsk> {
  if (trade.giveAsset === trade.getAsset || trade.giveAmount <= 0n || trade.getAmount <= 0n) throw new Refusal("SWAP_BAD");
  const paymentId = trade.paymentId ?? randomBytes(16);
  // Index 2: the spend's own outputs use 0 and 1.
  return { ...trade, paymentId, to: await ownReceivingKey(wallet), rho: wallet.secrets.noteRandom(paymentId, 2) };
}

const leafOf = async (wallet: Pick<Wallet, "prover">, owner: Hex32, asset: number, amount: bigint, rho: Hex32) =>
  wallet.prover.leaf(asset, amount.toString(), await wallet.prover.oc(owner, rho));

/** An asker will not tie up notes for longer than this on a quote. */
export const QUOTE_LASTS_AT_MOST = 900;

/**
 * The counterparty's half: gives `getAmount` of `getAsset` and demands `giveAmount` of `giveAsset`. Mark `built` as
 * pending before the quote is handed out. It uses a payment id of its own, never one the asker chose.
 */
export async function quoteSwap(wallet: Wallet, state: WalletState, ask: SwapAsk, own: { inputs: readonly OwnNote[]; deadline: number }): Promise<{ quote: SwapQuote; built: BuiltSpend }> {
  if (ask.giveAsset === ask.getAsset || ask.giveAmount <= 0n || ask.getAmount <= 0n || !isField(ask.rho)) throw new Refusal("SWAP_BAD");
  const me = await ownReceivingKey(wallet);
  const rho = hex32(reduce(randomBytes(64)));
  const change = own.inputs.reduce((n, i) => n + i.amount, 0n) - ask.getAmount;
  if (change < 0n) throw new Refusal("NOT_ENOUGH");
  const built = await buildSpend(wallet, state, {
    asset: ask.getAsset, inputs: own.inputs, deadline: own.deadline,
    requireLeaf: await leafOf(wallet, me.owner, ask.giveAsset, ask.giveAmount, rho),
    outputs: [{ to: ask.to, amount: ask.getAmount, kind: KIND.swap, rho: ask.rho }, { to: me, amount: change, kind: KIND.change }],
  });
  // The note to come is one to expect as well.
  built.expected.push({ paymentId: built.pending.paymentId, asset: ask.giveAsset, amount: ask.giveAmount, rho, kind: KIND.swap });
  return { quote: { to: me, rho, side: built.spend }, built };
}

/**
 * The asker's check of a quote and then their own half. Refuses unless the counterparty's half makes exactly the note
 * asked for, readable by the asker, and demands exactly the note offered.
 */
export async function acceptSwap(wallet: Wallet, state: WalletState, ask: SwapAsk, quote: SwapQuote, own: { inputs: readonly OwnNote[]; now: number }): Promise<BuiltSpend> {
  const { side } = quote;
  const me = await ownReceivingKey(wallet);
  const demanded = await leafOf(wallet, me.owner, ask.getAsset, ask.getAmount, ask.rho);
  const offered = await leafOf(wallet, quote.to.owner, ask.giveAsset, ask.giveAmount, quote.rho);
  const [, , , cm1, , pubOut, pubAsset] = side.inputs;
  const s = side.side;
  if (side.inputs.length !== 7 || cm1 !== demanded) throw new Refusal("QUOTE_WRONG_NOTE");
  if (s.requireLeaf !== offered) throw new Refusal("QUOTE_WRONG_DEMAND");
  if (s.recipient !== null || s.relayer !== null || s.fee !== 0n || BigInt(`0x${pubOut}`) !== 0n || BigInt(`0x${pubAsset}`) !== 0n) throw new Refusal("QUOTE_PAYS_OUT");
  if (s.deadline <= own.now) throw new Refusal("QUOTE_EXPIRED");
  if (s.deadline > own.now + QUOTE_LASTS_AT_MOST) throw new Refusal("QUOTE_TOO_LONG");
  const note = openNote(s.sealed[0], wallet.secrets.viewSecret(), me.viewPublic);
  if (!note || note.asset !== ask.getAsset || note.amount !== ask.getAmount || note.rho !== ask.rho) throw new Refusal("QUOTE_UNREADABLE");
  const ext = extOf(wallet.target.passphrase, wallet.target.pool, s);
  if (!await wallet.prover.verify(wallet.target.verifyingKey, side.proof, [...side.inputs, ext])) throw new Refusal("PROOF_INVALID");

  const change = own.inputs.reduce((n, i) => n + i.amount, 0n) - ask.giveAmount;
  if (change < 0n) throw new Refusal("NOT_ENOUGH");
  const built = await buildSpend(wallet, state, {
    asset: ask.giveAsset, inputs: own.inputs, deadline: s.deadline, requireLeaf: demanded, paymentId: ask.paymentId,
    outputs: [{ to: quote.to, amount: ask.giveAmount, kind: KIND.swap, rho: quote.rho }, { to: me, amount: change, kind: KIND.change }],
  });
  built.expected.push({ paymentId: built.pending.paymentId, asset: ask.getAsset, amount: ask.getAmount, rho: ask.rho, kind: KIND.swap });
  return built;
}
