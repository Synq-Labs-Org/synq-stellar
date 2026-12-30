/** LOCAL_UNIT fixtures for a proposal of rules: the contract's Params struct, encoded by the Stellar SDK. Nothing here is deployed. */
import { createHash } from "node:crypto";
import { Keypair, nativeToScVal, xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { TESTNET_NETWORK_ID } from "../src/lib/network.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { address, bytes, HOLDER, i128, MEMBER, OTHER_CONTRACT, payloadOf, SECONDS, u32, u64, VAULT, MANDATE, type Tree } from "./asset-groups-fixtures.ts";
import { GROUP } from "./helpers.ts";

/** An agent is an account, never a contract or a member. */
export const AGENT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();

export const map = (fields: Record<string, xdr.ScVal>): xdr.ScVal => xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })));
export const vec = (items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items);
export const limit = (maxAction = 0n): xdr.ScVal => map({
  max_action: i128(maxAction), max_period_spend: i128(0n), agent_budget: i128(0n), min_liquid_bps: u32(0), expense_max_op: i128(0n), expense_max_period: i128(0n),
});
export const price = (over: Record<string, xdr.ScVal> = {}): xdr.ScVal => map({
  reflector_max_age: u64(600), xlm_max_age: u64(14_400), usdc_max_age: u64(90_000), max_divergence_bps: u32(200), haircut_bps: u32(200),
  min_rate: nativeToScVal(1n, { type: "i128" }), max_rate: i128(100_000_000n), priced_deposit: xdr.ScVal.scvBool(false),
  op: map({ bps: u32(200), amount: i128(1n) }), member: map({ bps: u32(300), amount: i128(1n) }), period: map({ bps: u32(500), amount: i128(1n) }),
  life_bps: u32(1500), xlm_min_bps: u32(0), xlm_max_bps: u32(10_000), ...over,
});

export interface ParamsOver { members?: string[]; version?: bigint; fields?: Record<string, xdr.ScVal> }
/** The hash of written terms, as the server puts it into the rules. */
export const writtenHash = (text: string): string => createHash("sha256").update(text).digest("hex");

export function firstParams({ members = [MEMBER, HOLDER], version = 1n, fields = {} }: ParamsOver = {}): xdr.ScVal {
  return map({
    schema: u32(1), version: u32(Number(version)), group_id: bytes("66".repeat(32)), network_id: bytes(TESTNET_NETWORK_ID), vault: address(VAULT),
    authority: address(OTHER_CONTRACT), mode: u32(2), usdc: address(TOKENS.USDC), xlm: address(TOKENS.XLM), members: vec(members.map(address)),
    assets: vec([limit(), limit()]), pools: vec([]), price: vec([price()]), expense_payee: vec([]), period_secs: u64(86_400), agent: address(AGENT),
    agent_expires_at: u64(SECONDS + 365 * 86_400), approval_deadline: u64(SECONDS + 14 * 86_400), expires_at: u64(SECONDS + 365 * 86_400),
    terms_hash: bytes(writtenHash("No further written terms.")), ...fields,
  });
}

/** The operation as the server would prepare it: the entry and the described call hold the same bytes. */
export function proposal(params: xdr.ScVal, over: { entry?: xdr.ScVal } = {}) {
  const tree = (value: xdr.ScVal): Tree => ({ contract: MANDATE, fn: "propose", args: [address(MEMBER), value], sub: [] });
  const made = payloadOf(tree(over.entry ?? params));
  return {
    operationId: "33333333-3333-4333-8333-333333333333", kind: "MANDATE_PROPOSE", groupId: GROUP, networkId: TESTNET_NETWORK_ID,
    invocation: {
      contract: MANDATE, function: "propose", subInvocations: [],
      args: [{ name: "proposer", type: "address", value: MEMBER }, { name: "params", type: "scval", value: params.toXdr("base64") }],
    },
    summary: "Server words", terms: null, signingPayload: made.challenge, expiresAt: made.expiresAt, rpId: "localhost", credentialId: "AQID",
    allowCredentials: [{ type: "public-key", id: "AQID" }],
    authorization: { unsignedEntry: made.unsignedEntry, contextRuleIds: made.contextRuleIds, networkPassphrase: made.networkPassphrase },
  };
}

type Json = Record<string, unknown>;
/** The vectors' JSON shape as the contract's struct, with no rule applied, so that broken terms can be written too. */
export function encodeTerms(p: Json): xdr.ScVal {
  const num = (v: unknown) => u32(v as number);
  const amt = (v: unknown) => nativeToScVal(BigInt(v as string), { type: "i128" });
  const time = (v: unknown) => nativeToScVal(BigInt(v as string), { type: "u64" });
  const limits = (l: Json) => map({
    max_action: amt(l.maxAction), max_period_spend: amt(l.maxPeriodSpend), agent_budget: amt(l.agentBudget), min_liquid_bps: num(l.minLiquidBps),
    expense_max_op: amt(l.expenseMaxOp), expense_max_period: amt(l.expenseMaxPeriod),
  });
  const cap = (c: Json) => map({ bps: num(c.bps), amount: amt(c.amount) });
  return map({
    schema: num(p.schema), version: num(p.version), group_id: bytes(p.groupId as string), network_id: bytes(p.networkId as string),
    vault: address(p.vault as string), authority: address(p.authority as string),
    mode: num(["USDC_ONLY", "XLM_ONLY", "MIXED"].indexOf(p.mode as string) >>> 0), usdc: address(p.usdc as string), xlm: address(p.xlm as string),
    members: vec((p.members as string[]).map(address)), assets: vec((p.assets as Json[]).map(limits)),
    pools: vec((p.pools as Json[]).map((r) => map({ pool: address(r.pool as string), wasm_hash: bytes(r.wasmHash as string), asset: num(r.asset), max_exposure_bps: num(r.maxExposureBps) }))),
    price: vec((p.price as Json[]).map((q) => map({
      reflector_max_age: time(q.reflectorMaxAge), xlm_max_age: time(q.xlmMaxAge), usdc_max_age: time(q.usdcMaxAge),
      max_divergence_bps: num(q.maxDivergenceBps), haircut_bps: num(q.haircutBps), min_rate: amt(q.minRate), max_rate: amt(q.maxRate),
      priced_deposit: xdr.ScVal.scvBool(q.pricedDeposit as boolean), op: cap(q.op as Json), member: cap(q.member as Json), period: cap(q.period as Json),
      life_bps: num(q.lifeBps), xlm_min_bps: num(q.xlmMinBps), xlm_max_bps: num(q.xlmMaxBps),
    }))),
    expense_payee: vec((p.expensePayee as string[]).map(address)), period_secs: time(p.periodSecs), agent: address(p.agent as string),
    agent_expires_at: time(p.agentExpiresAt), approval_deadline: time(p.approvalDeadline), expires_at: time(p.expiresAt), terms_hash: bytes(p.termsHash as string),
  });
}
