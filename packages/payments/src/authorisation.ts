/**
 * What a payment's approval must look like, as plain data: the router call and, for each signer, the whole tree they
 * authorise. The router is described through a port ({@link RouterPort}); whatever it says is checked here against
 * the intent before anyone is asked to sign, and the tree is compared entry by entry with a simulation and with what
 * was signed. Only token transfers and the vault's own `deposit` may appear below the router call.
 */
import { createHash } from "node:crypto";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { decodeAuth, stableJson, toWire, type ExpectedAuth, type Invocation, type WireAuth } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { requireAsset } from "@sync-stellar/registry";
import { isSwap, type PaymentIntent } from "./intent.ts";
import { SWAP_FUNCTION, swapRequestHash, swapSignedSummary, swapSpends } from "./swap-contract.ts";
import { checkSwapAuthorisation, swapEffectsMatch } from "./swap-effects.ts";

export type Arg =
  | { readonly type: "address"; readonly value: string }
  | { readonly type: "i128" | "u64"; readonly value: string }
  | { readonly type: "u32"; readonly value: number }
  | { readonly type: "bytes32" | "bytes"; readonly value: string }
  /** A contract struct: a map of symbol keys, sorted. */
  | { readonly type: "struct"; readonly fields: Readonly<Record<string, Arg>> }
  /** A value passed through as base64 XDR, such as the vault's NavQuote. */
  | { readonly type: "xdr"; readonly value: string };

export interface Node { readonly contract: string; readonly fn: string; readonly args: readonly Arg[]; readonly sub: readonly Node[] }

export interface Authorisation {
  readonly call: { readonly contract: string; readonly fn: string; readonly args: readonly Arg[] };
  readonly entries: readonly { readonly signer: string; readonly root: Node }[];
}

/** The deployed router, as the contract work will supply it. The intent ID is the operation ID it keeps a receipt under. */
export interface RouterPort {
  readonly contract: string;
  /** Pinned in the contract: where the fee goes. */
  readonly feeRecipient: string;
  /** The factory the router is pinned to for new accounts. */
  readonly accountFactory: string;
  /** The most each token's fee may be, fixed in the contract. */
  readonly feeCeilings: { readonly XLM: bigint; readonly USDC: bigint };
  describe(intent: PaymentIntent): Authorisation;
}

export interface Transfer { readonly token: string; readonly from: string; readonly to: string; readonly atoms: string }

/** Every token movement the intent allows, and no other. */
export function expectedTransfers(intent: PaymentIntent): Transfer[] {
  const { terms, fee } = intent;
  if (isSwap(intent)) return swapSpends(intent);
  const token = requireAsset(terms.inputAssetId).contract;
  const move = (from: string, to: string, atoms = terms.amountAtoms, of = token): Transfer => ({ token: of, from, to, atoms });
  const paid = move(terms.payer.address, fee.recipient, fee.atoms, requireAsset(fee.assetId).contract);
  if (terms.kind === "PAYMENT" || terms.kind === "CREATE_AND_PAY") return [move(terms.payer.address, terms.recipient.address), paid];
  if (terms.kind === "VAULT_DEPOSIT") return [move(terms.member.address, terms.recipient.address), paid];
  return [move(terms.payer.address, terms.member.address), move(terms.member.address, terms.recipient.address), paid];
}

export const ROUTER_FUNCTIONS = {
  ROUTER_PAY: "pay", ROUTER_CREATE_AND_PAY: "create_and_pay", ROUTER_DEPOSIT: "deposit", ROUTER_FUNDED_DEPOSIT: "fund_and_deposit",
} as const;

export const signersOf = (intent: PaymentIntent): string[] =>
  intent.terms.kind === "FUNDED_DEPOSIT" ? [intent.terms.payer.address, intent.terms.member.address] : [intent.terms.payer.address];

export function toScVal(arg: Arg): xdr.ScVal {
  switch (arg.type) {
    case "address": return nativeToScVal(Address.fromString(arg.value));
    case "i128": return nativeToScVal(BigInt(arg.value), { type: "i128" });
    case "u64": return nativeToScVal(BigInt(arg.value), { type: "u64" });
    case "u32": return nativeToScVal(arg.value, { type: "u32" });
    case "bytes32": {
      if (!/^[0-9a-f]{64}$/.test(arg.value)) throw new Refusal("AUTHORISATION_INVALID", { reason: "BYTES32" });
      return xdr.ScVal.scvBytes(Buffer.from(arg.value, "hex"));
    }
    case "xdr": return xdr.ScVal.fromXdr(arg.value, "base64");
    case "bytes": {
      if (!/^([0-9a-f]{2})+$/.test(arg.value)) throw new Refusal("AUTHORISATION_INVALID", { reason: "BYTES" });
      return xdr.ScVal.scvBytes(Buffer.from(arg.value, "hex"));
    }
    case "struct": return xdr.ScVal.scvMap(Object.keys(arg.fields).sort().map((key) =>
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: toScVal(arg.fields[key]!) })));
  }
}

export const toInvocation = (node: Node): Invocation =>
  ({ contract: node.contract, fn: node.fn, args: node.args.map(toScVal), sub: node.sub.map(toInvocation) });
export const toExpectedAuth = (a: Authorisation): ExpectedAuth[] => a.entries.map((e) => ({ address: e.signer, invocation: toInvocation(e.root) }));

const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);

const addressArg = (value: string): Arg => ({ type: "address", value });

/** The router call's arguments as contracts/payment-router declares them: each in its position, under its name. */
export function routerArguments(intent: PaymentIntent): Arg[] {
  const { terms } = intent;
  const token = addressArg(requireAsset(terms.inputAssetId).contract);
  const amount: Arg = { type: "i128", value: terms.amountAtoms };
  const fee: Arg = { type: "struct", fields: {
    token: addressArg(requireAsset(intent.fee.assetId).contract), amount: { type: "i128", value: intent.fee.atoms },
    expires_ledger: { type: "u32", value: intent.expiresLedger }, id: { type: "bytes32", value: intent.intentId },
  } };
  if (terms.kind === "PAYMENT") return [addressArg(terms.payer.address), token, addressArg(terms.recipient.address), amount, fee];
  if (terms.kind === "CREATE_AND_PAY") return [{ type: "bytes", value: terms.keyData }, token, addressArg(terms.recipient.address), amount, fee];
  if (isSwap(intent)) throw new Refusal("AUTHORISATION_INVALID", { reason: "NOT_A_ROUTER_CALL" });
  const d = terms.deposit;
  const deposit: Arg = { type: "struct", fields: {
    vault: addressArg(terms.recipient.address), asset: token, amount, min_shares: { type: "i128", value: d.minSharesAtoms },
    key: { type: "bytes32", value: d.depositKey }, mandate_hash: { type: "bytes32", value: d.mandateHash },
    deadline: { type: "u64", value: String(d.deadline) }, quote: { type: "xdr", value: d.navQuote },
  } };
  if (terms.kind === "VAULT_DEPOSIT") return [addressArg(terms.member.address), deposit, fee];
  return [addressArg(terms.payer.address), addressArg(terms.member.address), deposit, fee];
}

const RECEIPT_ACTIONS = { pay: "pay", deposit: "deposit", fund_and_deposit: "fund", create_and_pay: "create" } as const;

/** What the router's receipt holds for this call: the hash of the action's name and arguments as XDR. */
export function requestHashOf(call: Authorisation["call"]): string {
  if (call.fn === SWAP_FUNCTION) return swapRequestHash(call.args);
  const action = RECEIPT_ACTIONS[call.fn as keyof typeof RECEIPT_ACTIONS];
  return createHash("sha256").update(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(action), ...call.args.map(toScVal)]).toXdr()).digest("hex");
}

/** What an approval screen may show as approved: read from the arguments that are signed, and nothing else. */
export function signedSummary(call: Authorisation["call"]): Readonly<Record<string, string>> {
  if (call.fn === SWAP_FUNCTION) return swapSignedSummary(call);
  const out: Record<string, string> = { action: call.fn };
  const value = (arg: Arg): string => (arg.type === "struct" ? "" : String(arg.value));
  const names: Record<string, readonly string[]> = {
    pay: ["payer", "tokenContract", "recipient", "amountAtoms"],
    create_and_pay: ["keyData", "tokenContract", "recipient", "amountAtoms"],
    deposit: ["member"], fund_and_deposit: ["payer", "member"],
  };
  const fields: Record<string, string> = {
    vault: "vault", asset: "tokenContract", amount: "amountAtoms", min_shares: "minSharesAtoms", key: "depositKey", mandate_hash: "mandateHash",
    deadline: "deadline",
  };
  for (const [i, arg] of call.args.entries()) {
    if (arg.type !== "struct") out[names[call.fn]![i]!] = value(arg);
    else if ("expires_ledger" in arg.fields) {
      Object.assign(out, { feeTokenContract: value(arg.fields.token!), feeAtoms: value(arg.fields.amount!), expiresLedger: value(arg.fields.expires_ledger!), intentId: value(arg.fields.id!) });
    } else for (const [field, name] of Object.entries(fields)) out[name] = value(arg.fields[field]!);
  }
  return out;
}

/** Refuses a description that moves, names or calls anything the intent does not. */
export function checkAuthorisation(intent: PaymentIntent, description: Authorisation, port: Pick<RouterPort, "contract" | "feeRecipient" | "feeCeilings">): void {
  if (isSwap(intent)) return checkSwapAuthorisation(intent, description, port);
  const bad = (reason: string) => new Refusal("AUTHORISATION_INVALID", { reason });
  const { terms, fee } = intent;
  const { call, entries } = description;
  if (call.contract !== port.contract || intent.route.contract !== port.contract || fee.recipient !== port.feeRecipient) throw bad("ROUTER");
  if (call.fn !== ROUTER_FUNCTIONS[intent.route.id as keyof typeof ROUTER_FUNCTIONS]) throw bad("FUNCTION");
  if (BigInt(fee.atoms) > port.feeCeilings[fee.mode]) throw bad("FEE_ABOVE_CEILING");
  if (!same(entries.map((e) => e.signer), signersOf(intent))) throw bad("SIGNERS");

  if (!same(call.args, routerArguments(intent))) throw bad("ARGUMENTS");

  const vaultDeposit = terms.kind === "PAYMENT" || terms.kind === "CREATE_AND_PAY" ? null : {
    contract: terms.recipient.address, fn: "deposit",
    args: [
      { type: "address", value: terms.member.address }, { type: "i128", value: terms.amountAtoms },
      { type: "i128", value: terms.deposit.minSharesAtoms }, { type: "bytes32", value: terms.deposit.depositKey },
      { type: "bytes32", value: terms.deposit.mandateHash }, { type: "u64", value: String(terms.deposit.deadline) },
      { type: "xdr", value: terms.deposit.navQuote },
    ] satisfies Arg[],
  };
  const moved: Transfer[] = [];
  let deposits = 0;
  const transfer = (node: Node, signer: string) => {
    const [from, to, amount] = node.args;
    if (node.fn !== "transfer" || node.args.length !== 3 || node.sub.length || from?.type !== "address" || to?.type !== "address" || amount?.type !== "i128") throw bad("CALL_NOT_ALLOWED");
    if (from.value !== signer) throw bad("TRANSFER_FROM_ANOTHER");
    moved.push({ token: node.contract, from: from.value, to: to.value, atoms: amount.value });
  };
  for (const { signer, root } of entries) {
    if (!same({ contract: root.contract, fn: root.fn, args: root.args }, call)) throw bad("ROOT");
    for (const node of root.sub) {
      if (vaultDeposit && node.contract === vaultDeposit.contract) {
        if (!same({ contract: node.contract, fn: node.fn, args: node.args }, vaultDeposit) || signer !== (terms as { member: { address: string } }).member.address) throw bad("VAULT_CALL");
        deposits += 1;
        for (const child of node.sub) transfer(child, signer);
      } else transfer(node, signer);
    }
  }
  if (deposits !== (vaultDeposit ? 1 : 0)) throw bad("VAULT_CALL");
  const sorted = (list: readonly Transfer[]) => list.map(stableJson).sort();
  if (!same(sorted(moved), sorted(expectedTransfers(intent)))) throw bad("TRANSFERS");
}

export interface EntryComparison { readonly signer: string; readonly result: "MATCH" | "MISMATCH" | "MISSING" | "UNEXPECTED" }

/** How many authorization contexts a tree has: the account's rule ID is sent once for each. */
export const contextsOf = (node: Node): number => node.sub.reduce((sum, child) => sum + contextsOf(child), 1);

/** Entry by entry, for showing what differs. `source` stands for source-account credentials. */
export function compareWithSimulation(description: Authorisation, entries: readonly xdr.SorobanAuthorizationEntry[], source: string): EntryComparison[] {
  const got: (WireAuth | null)[] = entries.map((entry) => decodeAuth(entry, source));
  const out: EntryComparison[] = description.entries.map(({ signer, root }) => {
    const at = got.findIndex((g) => g?.address === signer);
    if (at < 0) return { signer, result: "MISSING" };
    const found = got[at]!;
    got[at] = null;
    return { signer, result: same(found.invocation, toWire(toInvocation(root))) ? "MATCH" : "MISMATCH" };
  });
  for (const extra of got) if (extra) out.push({ signer: extra.address, result: "UNEXPECTED" });
  return out;
}

export interface Observation {
  readonly transfers: readonly Transfer[];
  /** What the router returned, if a number: the shares of a deposit. */
  readonly returnedAtoms: string | null;
  /** The close time of its ledger, unix seconds. Read for a swap, which is not done without it. */
  readonly closeTime?: number;
}

/**
 * Whether a confirmed transaction did what was approved: every transfer of the intent exactly once, nothing else out of
 * a signer's pocket, and for a deposit at least the shares asked for.
 */
export function effectsMatch(intent: PaymentIntent, observed: Observation): boolean {
  if (isSwap(intent)) return swapEffectsMatch(intent, observed);
  const signers = new Set(signersOf(intent));
  const deposit = intent.terms.kind === "VAULT_DEPOSIT" || intent.terms.kind === "FUNDED_DEPOSIT" ? intent.terms : null;
  if (deposit) signers.add(deposit.member.address);
  const sorted = (list: readonly Transfer[]) => list.map((t) => stableJson({ token: t.token, from: t.from, to: t.to, atoms: t.atoms })).sort();
  if (!same(sorted(observed.transfers.filter((t) => signers.has(t.from))), sorted(expectedTransfers(intent)))) return false;
  if (!deposit) return true;
  return observed.returnedAtoms !== null && /^[1-9][0-9]*$/.test(observed.returnedAtoms)
    && BigInt(observed.returnedAtoms) >= BigInt(deposit.deposit.minSharesAtoms);
}
