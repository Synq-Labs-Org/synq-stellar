/**
 * Every call a one-time address may sign, and no other. The address is always the member, payer and lender: no call
 * takes that from a request. What a person is shown is made from the same values as what is signed.
 */
import { Asset, StrKey, xdr } from "@stellar/stellar-sdk";
import { assetCalls, chainReads, REVIEWED_POOLS, type AssetGroup, type CodeHashes } from "@sync-stellar/asset-groups";
import { readContractIdentity, type ChainClient, type Invocation } from "@sync-stellar/chain-stellar";
import { refuse } from "./refuse.ts";

/** Blend's test dollar, the private pool's dollar. Circle's test USDC never enters the pool. */
export const TEST_DOLLAR = new Asset("USDC", "GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56");
export const TEST_DOLLAR_CONTRACT = "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU";
export const XLM_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
export const LENDING_POOL = REVIEWED_POOLS[0]!;
export const ASSET_ID = { XLM: 1, DOLLAR: 2 } as const;
export type Coin = keyof typeof ASSET_ID;
export const COIN_CONTRACT: Record<Coin, string> = { XLM: XLM_CONTRACT, DOLLAR: TEST_DOLLAR_CONTRACT };
/** Asking Blend for more than is there takes all of it, so nothing is left behind. */
export const WITHDRAW_ALL = (1n << 63n) - 1n;

export interface RouteContext {
  /** The reviewed code of a group's three contracts. */
  readonly groupCode: CodeHashes;
  /** Null until the pool is deployed: paying back is then refused. */
  readonly privatePool: { readonly address: string; readonly wasmHash: string } | null;
}

export type GroupCall =
  | { kind: "propose"; params: xdr.ScVal }
  | { kind: "approve"; hash: string }
  | { kind: "activate"; hash: string }
  | { kind: "deposit"; coin: Coin; amount: bigint; minShares: bigint; mandateHash: string; deadline: bigint; opId: string }
  | { kind: "deposit_ratio"; maxUsdc: bigint; maxXlm: bigint; take: readonly [bigint, bigint]; minShares: bigint; mandateHash: string; deadline: bigint; opId: string }
  | { kind: "request_redeem"; shares: bigint; minUsdc: bigint; minXlm: bigint; deadline: bigint; opId: string }
  | { kind: "cancel_redeem"; id: string }
  | { kind: "unwind_for_exit"; id: string; pool: string; asset: "USDC" | "XLM" }
  | { kind: "redeem_in_kind"; shares: bigint; minUsdc: bigint; minXlm: bigint; forfeit: readonly assetCalls.Leg[]; opId: string }
  | { kind: "pay_out_former"; holder: string }
  | { kind: "pause" }
  | { kind: "revoke_agent" };
export type RouteCall =
  | (GroupCall & { group: AssetGroup })
  | { kind: "lend"; coin: Coin; amount: bigint }
  | { kind: "withdraw"; coin: Coin; amount: bigint | "all" }
  | { kind: "pay_in"; coin: Coin; amount: bigint; oc: string; sealed: Uint8Array };

export interface Prepared {
  readonly kind: RouteCall["kind"];
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly assetCalls.Arg[];
  readonly transfers: readonly assetCalls.Transfer[];
  /** Whose signature the call needs; null for a call anybody may send. */
  readonly signer: string | null;
}

const MAX_I128 = (1n << 127n) - 1n;
const positive = (n: bigint, field: string) => { if (!(n > 0n && n <= MAX_I128)) refuse(field); };
const atLeastZero = (n: bigint, field: string) => { if (!(n >= 0n && n <= MAX_I128)) refuse(field); };
const hex32 = (h: string, field: string) => { if (!/^[0-9a-f]{64}$/.test(h)) refuse(field); };
const time = (n: bigint) => { if (!(n > 0n && n < 1n << 64n)) refuse("deadline"); };

const symbol = (s: string) => xdr.ScVal.scvSymbol(s);
const entry = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: symbol(name), val });

function groupCall(address: string, call: GroupCall & { group: AssetGroup }): assetCalls.Call {
  const g = call.group;
  switch (call.kind) {
    case "propose": return assetCalls.propose(g, address, call.params);
    case "approve": hex32(call.hash, "hash"); return assetCalls.approve(g, address, call.hash);
    case "activate": hex32(call.hash, "hash");
      return { kind: "MANDATE_APPROVAL", contract: g.addresses.mandate, fn: "activate", transfers: [], args: [{ name: "hash", type: "bytes32", val: chainReads.bytes32Val(call.hash) }] };
    case "deposit":
      positive(call.amount, "amount"); positive(call.minShares, "minShares"); hex32(call.mandateHash, "mandateHash"); hex32(call.opId, "opId"); time(call.deadline);
      // Never at a price: a price would let the number of shares move under the signature.
      return assetCalls.depositOne(g, { member: address, asset: call.coin === "XLM" ? "XLM" : "USDC", amount: call.amount, minShares: call.minShares,
        mandateHash: call.mandateHash, deadline: call.deadline, opId: call.opId, allowPriced: false });
    case "deposit_ratio":
      atLeastZero(call.maxUsdc, "maxUsdc"); atLeastZero(call.maxXlm, "maxXlm"); positive(call.minShares, "minShares");
      if (call.take[0] < 0n || call.take[1] < 0n || call.take[0] > call.maxUsdc || call.take[1] > call.maxXlm) refuse("take");
      hex32(call.mandateHash, "mandateHash"); hex32(call.opId, "opId"); time(call.deadline);
      return assetCalls.depositBoth(g, { member: address, maxUsdc: call.maxUsdc, maxXlm: call.maxXlm, take: call.take, minShares: call.minShares,
        mandateHash: call.mandateHash, deadline: call.deadline, opId: call.opId });
    case "request_redeem":
      positive(call.shares, "shares"); atLeastZero(call.minUsdc, "minUsdc"); atLeastZero(call.minXlm, "minXlm"); hex32(call.opId, "opId"); time(call.deadline);
      return assetCalls.requestRedeem(g, { member: address, ...call });
    case "cancel_redeem": hex32(call.id, "id"); return assetCalls.cancelRedeem(g, address, address, call.id);
    case "unwind_for_exit": hex32(call.id, "id"); return assetCalls.unwindForExit(g, address, call.id, call.pool, call.asset);
    case "redeem_in_kind":
      positive(call.shares, "shares"); atLeastZero(call.minUsdc, "minUsdc"); atLeastZero(call.minXlm, "minXlm"); hex32(call.opId, "opId");
      return assetCalls.redeemInKind(g, { member: address, ...call });
    case "pay_out_former": return assetCalls.payOutFormer(g, address, call.holder);
    case "pause": return assetCalls.pause(g, address);
    case "revoke_agent": return assetCalls.revokeAgent(g, address);
    default: return refuse("kind");
  }
}

/** Builds one listed call for `address`. Anything not listed, or moving any other token, is refused. */
export function prepareCall(address: string, call: RouteCall, context: RouteContext): Prepared {
  if (!StrKey.isValidEd25519PublicKey(address)) refuse("address");
  const done = (contract: string, fn: string, args: readonly assetCalls.Arg[], transfers: readonly assetCalls.Transfer[]): Prepared => {
    for (const t of transfers) {
      if (t.from !== address || (t.token !== XLM_CONTRACT && t.token !== TEST_DOLLAR_CONTRACT)) refuse("token", "only XLM and the test dollar");
    }
    return { kind: call.kind, contract, fn, args, transfers, signer: call.kind === "activate" ? null : address };
  };
  if (call.kind === "lend" || call.kind === "withdraw") {
    const token = COIN_CONTRACT[call.coin];
    if (!token || !LENDING_POOL.coins.includes(token)) refuse("coin", "the pinned pool does not lend this coin");
    const amount = call.amount === "all" ? WITHDRAW_ALL : call.amount;
    positive(amount, "amount");
    const me: assetCalls.Arg = { name: "from", type: "address", val: chainReads.addressVal(address) };
    // Supply (0) and Withdraw (1) of money that is not collateral.
    const request = xdr.ScVal.scvMap([
      entry("address", chainReads.addressVal(token)), entry("amount", chainReads.i128Val(amount)), entry("request_type", chainReads.u32Val(call.kind === "lend" ? 0 : 1)),
    ]);
    return done(LENDING_POOL.pool, "submit", [me, { ...me, name: "spender" }, { ...me, name: "to" }, { name: "requests", type: "scval", val: xdr.ScVal.scvVec([request]) }],
      call.kind === "lend" ? [{ token, from: address, to: LENDING_POOL.pool, amount }] : []);
  }
  if (call.kind === "pay_in") {
    const pool = context.privatePool ?? refuse("privatePool", "the private pool is not deployed");
    positive(call.amount, "amount");
    if (call.amount >= 1n << 64n) refuse("amount");
    hex32(call.oc, "oc");
    if (call.sealed.length !== 176) refuse("sealed");
    const asset = ASSET_ID[call.coin] ?? refuse("coin");
    return done(pool.address, "pay_in", [
      { name: "from", type: "address", val: chainReads.addressVal(address) },
      { name: "asset", type: "u32", val: chainReads.u32Val(asset) },
      { name: "amount", type: "u64", val: chainReads.u64Val(call.amount) },
      { name: "oc", type: "bytes32", val: chainReads.bytes32Val(call.oc) },
      { name: "sealed", type: "scval", val: xdr.ScVal.scvBytes(Buffer.from(call.sealed)) },
    ], [{ token: COIN_CONTRACT[call.coin], from: address, to: pool.address, amount: call.amount }]);
  }
  const built = groupCall(address, call);
  return done(built.contract, built.fn, built.args, built.transfers);
}

export const invocationOf = (p: Pick<Prepared, "contract" | "fn" | "args" | "transfers">): Invocation => ({
  contract: p.contract, fn: p.fn, args: p.args.map((a) => a.val),
  sub: p.transfers.map((t) => ({ contract: t.token, fn: "transfer", args: assetCalls.transferArgs(t).map((a) => a.val), sub: [] })),
});

/** The call as a person is shown it, in the form the app already uses. */
export const shownCall = (p: Prepared) => assetCalls.invocationOf(p as unknown as assetCalls.Call);

/**
 * Reads the chain before anything is signed. Money goes in only to contracts running the reviewed code and wired to each
 * other; a way out asks only for the code of the one contract called, so a broken neighbour never holds money back.
 */
export async function verifyTarget(client: ChainClient, call: RouteCall, context: RouteContext): Promise<void> {
  const runs = async (contract: string, hash: string) => {
    if ((await readContractIdentity(client, contract)).wasmHash !== hash) refuse("code", "not the reviewed contract");
  };
  if (call.kind === "lend" || call.kind === "withdraw") return runs(LENDING_POOL.pool, LENDING_POOL.codeHash);
  if (call.kind === "pay_in") {
    const pool = context.privatePool ?? refuse("privatePool");
    return runs(pool.address, pool.wasmHash);
  }
  const g = call.group;
  const role = ["propose", "approve", "activate", "pause", "revoke_agent"].includes(call.kind) ? "mandate" as const : "vault" as const;
  if (g.hashes[role] !== context.groupCode[role]) refuse("code", "not the reviewed contract");
  if (call.kind !== "deposit" && call.kind !== "deposit_ratio") return runs(g.addresses[role], context.groupCode[role]);
  if ((["mandate", "authority", "vault"] as const).some((r) => g.hashes[r] !== context.groupCode[r])) refuse("code", "not the reviewed contract");
  await chainReads.verifyLinks(client, g);
}
