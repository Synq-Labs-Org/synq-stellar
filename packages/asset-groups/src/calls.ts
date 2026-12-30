/**
 * The calls a member or the agent signs. Each is built here from typed values only: no contract, function or recipient
 * comes from a request except a pool the vault checks and a former holder it pays at their own address.
 */
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { evaluateAssetAction, parseAssetAction } from "@sync-stellar/kernel";
import type { AssetOperationKind, Invocation } from "@sync-stellar/schemas";
import { addressVal, bytes32Val, i128Val, u32Val, u64Val } from "./chain.ts";
import { ASSET_INDEX, tokenOf, type AssetGroup, type GroupAsset } from "./types.ts";

export interface Arg { readonly name: string; readonly val: xdr.ScVal; readonly type: Invocation["args"][number]["type"] }
export interface Transfer { readonly token: string; readonly from: string; readonly to: string; readonly amount: bigint }
export interface Call {
  readonly kind: AssetOperationKind;
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly Arg[];
  readonly transfers: readonly Transfer[];
}

const address = (name: string, a: string): Arg => ({ name, type: "address", val: addressVal(a) });
const bytes32 = (name: string, h: string): Arg => ({ name, type: "bytes32", val: bytes32Val(h) });
const u32 = (name: string, n: number): Arg => ({ name, type: "u32", val: u32Val(n) });
const u64 = (name: string, n: bigint): Arg => ({ name, type: "u64", val: u64Val(n) });
const i128 = (name: string, n: bigint): Arg => ({ name, type: "i128", val: i128Val(n) });
const bool = (name: string, b: boolean): Arg => ({ name, type: "bool", val: xdr.ScVal.scvBool(b) });
const scval = (name: string, val: xdr.ScVal): Arg => ({ name, type: "scval", val });

export const transferArgs = (t: Transfer): Arg[] => [address("from", t.from), address("to", t.to), i128("amount", t.amount)];

const shown = (a: Arg): Invocation["args"][number] => {
  const native = a.type === "scval" ? null : scValToNative(a.val) as unknown;
  return {
    name: a.name, type: a.type,
    value: a.type === "scval" ? a.val.toXdr("base64") : a.type === "bytes32" ? Buffer.from(native as Uint8Array).toString("hex") : String(native),
  };
};
/** The invocation as the client is shown it. */
export const invocationOf = (c: Call): Invocation => ({
  contract: c.contract, function: c.fn, args: c.args.map(shown),
  subInvocations: c.transfers.map((t) => ({ contract: t.token, function: "transfer", args: transferArgs(t).map(shown) })),
});

export function depositOne(g: AssetGroup, d: {
  member: string; asset: GroupAsset; amount: bigint; minShares: bigint; mandateHash: string; deadline: bigint; opId: string; allowPriced: boolean;
}): Call {
  return {
    kind: "DEPOSIT", contract: g.addresses.vault, fn: "deposit",
    args: [address("payer", d.member), address("member", d.member), u32("asset", ASSET_INDEX[d.asset]), i128("amount", d.amount),
      i128("min_shares", d.minShares), bytes32("mandate_hash", d.mandateHash), u64("deadline", d.deadline), bytes32("op_id", d.opId), bool("allow_priced", d.allowPriced)],
    transfers: [{ token: tokenOf(g, d.asset), from: d.member, to: g.addresses.vault, amount: d.amount }],
  };
}

export function depositBoth(g: AssetGroup, d: {
  member: string; maxUsdc: bigint; maxXlm: bigint; take: readonly [bigint, bigint]; minShares: bigint; mandateHash: string; deadline: bigint; opId: string;
}): Call {
  return {
    kind: "DEPOSIT", contract: g.addresses.vault, fn: "deposit_ratio",
    args: [address("payer", d.member), address("member", d.member), i128("max_usdc", d.maxUsdc), i128("max_xlm", d.maxXlm),
      i128("min_shares", d.minShares), bytes32("mandate_hash", d.mandateHash), u64("deadline", d.deadline), bytes32("op_id", d.opId)],
    transfers: ([[g.usdc, d.take[0]], [g.xlm, d.take[1]]] as const).filter(([, n]) => n > 0n)
      .map(([token, amount]) => ({ token, from: d.member, to: g.addresses.vault, amount })),
  };
}

export type Leg = { leg: "FREE" | "RESERVED"; asset: GroupAsset } | { leg: "POOL"; pool: string; asset: GroupAsset };
const legVal = (l: Leg): xdr.ScVal => xdr.ScVal.scvVec(l.leg === "POOL"
  ? [xdr.ScVal.scvSymbol("Pool"), addressVal(l.pool), u32Val(ASSET_INDEX[l.asset])]
  : [xdr.ScVal.scvSymbol(l.leg === "FREE" ? "Free" : "Reserved"), u32Val(ASSET_INDEX[l.asset])]);

export function redeemInKind(g: AssetGroup, d: { member: string; shares: bigint; minUsdc: bigint; minXlm: bigint; forfeit: readonly Leg[]; opId: string }): Call {
  return {
    kind: "REDEEM_IN_KIND", contract: g.addresses.vault, fn: "redeem_in_kind", transfers: [],
    args: [address("member", d.member), i128("shares", d.shares), i128("min_usdc", d.minUsdc), i128("min_xlm", d.minXlm),
      scval("forfeit", xdr.ScVal.scvVec(d.forfeit.map(legVal))), bytes32("op_id", d.opId)],
  };
}

export function requestRedeem(g: AssetGroup, d: { member: string; shares: bigint; minUsdc: bigint; minXlm: bigint; deadline: bigint; opId: string }): Call {
  return {
    kind: "REDEEM_REQUEST", contract: g.addresses.vault, fn: "request_redeem", transfers: [],
    args: [address("member", d.member), i128("shares", d.shares), i128("min_usdc", d.minUsdc), i128("min_xlm", d.minXlm),
      u64("deadline", d.deadline), bytes32("op_id", d.opId)],
  };
}

export const unwindForExit = (g: AssetGroup, member: string, id: string, pool: string, asset: GroupAsset): Call => ({
  kind: "ASSET_UNWIND", contract: g.addresses.vault, fn: "unwind_for_exit", transfers: [],
  args: [address("member", member), bytes32("id", id), address("pool", pool), u32("asset", ASSET_INDEX[asset])],
});
export const cancelRedeem = (g: AssetGroup, caller: string, member: string, id: string): Call => ({
  kind: "REDEEM_CANCEL", contract: g.addresses.vault, fn: "cancel_redeem", transfers: [],
  args: [address("caller", caller), address("member", member), bytes32("id", id)],
});
export const payOutFormer = (g: AssetGroup, member: string, holder: string): Call => ({
  kind: "ASSET_PAY_OUT", contract: g.addresses.vault, fn: "pay_out_former", transfers: [],
  args: [address("member", member), address("holder", holder)],
});
export const propose = (g: AssetGroup, proposer: string, params: xdr.ScVal): Call => ({
  kind: "MANDATE_PROPOSE", contract: g.addresses.mandate, fn: "propose", transfers: [],
  args: [address("proposer", proposer), scval("params", params)],
});
export const approve = (g: AssetGroup, member: string, hash: string): Call => ({
  kind: "MANDATE_APPROVAL", contract: g.addresses.mandate, fn: "approve", transfers: [],
  args: [address("member", member), bytes32("hash", hash)],
});
export const pause = (g: AssetGroup, member: string): Call =>
  ({ kind: "PAUSE", contract: g.addresses.mandate, fn: "pause", transfers: [], args: [address("member", member)] });
export const revokeAgent = (g: AssetGroup, member: string): Call =>
  ({ kind: "AGENT_REVOKE", contract: g.addresses.mandate, fn: "revoke_agent", transfers: [], args: [address("member", member)] });

/**
 * The only way an agent ticket is made. The plan is parsed (extra fields refused) and checked against the active terms
 * and a snapshot of the vault before anything exists to sign. A withdrawal from a lending pool must sign a minimum of
 * at least the amount it names.
 */
export function agentTicket(
  g: AssetGroup, rawPlan: unknown, mandate: unknown, snapshot: unknown, now: bigint,
  extra: { lease: bigint; snapshotHash: string; planHash: string },
): xdr.ScVal {
  const plan = parseAssetAction(rawPlan);
  if (plan.vault !== g.addresses.vault) throw new Refusal("TERMS_MISMATCH", { field: "vault" });
  if (plan.action === "WITHDRAW" && plan.minEffect < plan.amount) throw new Refusal("TERMS_MISMATCH", { field: "minEffect" });
  const decision = evaluateAssetAction(plan, mandate, snapshot, now);
  if (decision.verdict !== "ALLOW") throw new Refusal("TERMS_MISMATCH", { field: decision.reasons[0] ?? "DENIED" });
  const fields: Record<string, xdr.ScVal> = {
    agent: addressVal(plan.agent), lease: u64Val(extra.lease), action: u32Val({ SUPPLY: 1, WITHDRAW: 2, EXPENSE: 512 }[plan.action]),
    pool: addressVal(plan.pool), asset: addressVal(plan.asset), amount: i128Val(plan.amount), min_effect: i128Val(plan.minEffect),
    nonce: bytes32Val(plan.nonce), deadline: u64Val(plan.deadline), mandate_hash: bytes32Val(plan.mandateHash), epoch: u32Val(plan.epoch),
    snapshot_hash: bytes32Val(extra.snapshotHash), plan_hash: bytes32Val(extra.planHash),
  };
  return xdr.ScVal.scvMap(Object.keys(fields).sort().map((key) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key]! })));
}

export const fromAddressVal = (v: xdr.ScVal): string => Address.fromScVal(v).toString();
