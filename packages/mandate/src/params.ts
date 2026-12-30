import { createHash } from "node:crypto";
import { Address, xdr } from "@stellar/stellar-sdk";
import { I128_MAX, Refusal } from "@sync-stellar/domain";
import { compareAddresses } from "./address.ts";
import {
  decodeAddress, decodeBytes32, decodeI128, decodeStruct, decodeU32, decodeU64, decodeVec, parseExactScVal, sortedKeys,
  type ScValNode,
} from "./xdr-decode.ts";

export interface PoolRule { readonly pool: string; readonly wasmHash: string; readonly maxExposureBps: number }
export interface DebtRule { readonly asset: string; readonly maxDebt: bigint; readonly minHealthBps: number }

/** Mirrors `MandateParams` in docs/architecture/CONTRACT_ABI.md section 1. BytesN<32> is lowercase hex. */
export interface MandateParams {
  readonly version: number;
  readonly groupId: string;
  readonly networkId: string;
  readonly vault: string;
  readonly authority: string;
  readonly asset: string;
  readonly members: readonly string[];
  readonly pools: readonly PoolRule[];
  readonly debt: DebtRule | null;
  readonly minLiquidBps: number;
  readonly maxAction: bigint;
  readonly maxPeriodSpend: bigint;
  readonly periodSecs: bigint;
  readonly agentBudget: bigint;
  readonly agent: string;
  readonly agentExpiresAt: bigint;
  readonly oracleMaxAge: bigint;
  readonly oracleMaxDevBps: number;
  readonly approvalDeadline: bigint;
  readonly expiresAt: bigint;
  readonly termsHash: string;
}

const invalid = (field: string): Refusal => new Refusal("PARAMS_NOT_ENCODABLE", { field });

function u32(value: number, field: string): xdr.ScVal {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw invalid(field);
  return xdr.ScVal.scvU32(value);
}
function u64(value: bigint, field: string): xdr.ScVal {
  if (typeof value !== "bigint" || value < 0n || value >= 1n << 64n) throw invalid(field);
  return xdr.ScVal.scvU64(value);
}
function i128(value: bigint, field: string): xdr.ScVal {
  if (typeof value !== "bigint" || value < 0n || value > I128_MAX) throw invalid(field);
  return xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: value >> 64n, lo: value & 0xffffffffffffffffn }));
}
function bytes32(value: string, field: string): xdr.ScVal {
  if (!/^[0-9a-f]{64}$/.test(value)) throw invalid(field);
  return xdr.ScVal.scvBytes(Buffer.from(value, "hex"));
}
function address(value: string, field: string): xdr.ScVal {
  try {
    compareAddresses(value, value);
    return new Address(value).toScVal();
  } catch {
    throw invalid(field);
  }
}

/** A `#[contracttype]` struct is a map with symbol keys in byte order of the field names. */
function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(Object.keys(fields).sort().map((key) =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key]! })));
}

function ascending(addresses: readonly string[], field: string): void {
  for (let i = 1; i < addresses.length; i++) {
    if (compareAddresses(addresses[i - 1]!, addresses[i]!) >= 0) throw new Refusal("ADDRESSES_NOT_STRICTLY_ASCENDING", { field });
  }
}

export function paramsToScVal(params: MandateParams): xdr.ScVal {
  const members = params.members.map((m) => address(m, "members"));
  const pools = params.pools.map((p) => struct({
    pool: address(p.pool, "pools"),
    wasm_hash: bytes32(p.wasmHash, "pools"),
    max_exposure_bps: u32(p.maxExposureBps, "pools"),
  }));
  ascending(params.members, "members");
  ascending(params.pools.map((p) => p.pool), "pools");
  return struct({
    version: u32(params.version, "version"),
    group_id: bytes32(params.groupId, "groupId"),
    network_id: bytes32(params.networkId, "networkId"),
    vault: address(params.vault, "vault"),
    authority: address(params.authority, "authority"),
    asset: address(params.asset, "asset"),
    members: xdr.ScVal.scvVec(members),
    pools: xdr.ScVal.scvVec(pools),
    // Option<T>: None is void, Some(x) is x itself.
    debt: params.debt === null ? xdr.ScVal.scvVoid() : struct({
      asset: address(params.debt.asset, "debt"),
      max_debt: i128(params.debt.maxDebt, "debt"),
      min_health_bps: u32(params.debt.minHealthBps, "debt"),
    }),
    min_liquid_bps: u32(params.minLiquidBps, "minLiquidBps"),
    max_action: i128(params.maxAction, "maxAction"),
    max_period_spend: i128(params.maxPeriodSpend, "maxPeriodSpend"),
    period_secs: u64(params.periodSecs, "periodSecs"),
    agent_budget: i128(params.agentBudget, "agentBudget"),
    agent: address(params.agent, "agent"),
    agent_expires_at: u64(params.agentExpiresAt, "agentExpiresAt"),
    oracle_max_age: u64(params.oracleMaxAge, "oracleMaxAge"),
    oracle_max_dev_bps: u32(params.oracleMaxDevBps, "oracleMaxDevBps"),
    approval_deadline: u64(params.approvalDeadline, "approvalDeadline"),
    expires_at: u64(params.expiresAt, "expiresAt"),
    terms_hash: bytes32(params.termsHash, "termsHash"),
  });
}

export function encodeParams(params: MandateParams): { xdrHex: string; hash: string } {
  const bytes = paramsToScVal(params).toXDR();
  return { xdrHex: Buffer.from(bytes).toString("hex"), hash: createHash("sha256").update(bytes).digest("hex") };
}

// ---------------------------------------------------------------------------------------------------------------
// Strict decoding of the existing terms. Encoding and hashing above are unchanged; decode accepts only the exact
// canonical bytes the contract produces and re-encodes the decoded object to the same bytes.

const PARAM_KEYS = sortedKeys({
  version: 0, group_id: 0, network_id: 0, vault: 0, authority: 0, asset: 0, members: 0, pools: 0, debt: 0,
  min_liquid_bps: 0, max_action: 0, max_period_spend: 0, period_secs: 0, agent_budget: 0, agent: 0,
  agent_expires_at: 0, oracle_max_age: 0, oracle_max_dev_bps: 0, approval_deadline: 0, expires_at: 0, terms_hash: 0,
});
const POOL_KEYS = sortedKeys({ pool: 0, wasm_hash: 0, max_exposure_bps: 0 });
const DEBT_KEYS = sortedKeys({ asset: 0, max_debt: 0, min_health_bps: 0 });
const CODE = "PARAMS_NOT_CANONICAL";

function req(map: Map<string, ScValNode>, key: string, parent: string): ScValNode {
  const value = map.get(key);
  if (!value) throw new Refusal(CODE, { field: `${parent}.${key}` });
  return value;
}
function decodePool(node: ScValNode, field: string): PoolRule {
  const m = decodeStruct(node, POOL_KEYS, CODE, field);
  return {
    pool: decodeAddress(req(m, "pool", field), CODE, `${field}.pool`),
    wasmHash: decodeBytes32(req(m, "wasm_hash", field), CODE, `${field}.wasm_hash`),
    maxExposureBps: decodeU32(req(m, "max_exposure_bps", field), CODE, `${field}.max_exposure_bps`),
  };
}
function decodeDebt(node: ScValNode, field: string): DebtRule | null {
  if (node.type === "scvVoid") return null;
  const m = decodeStruct(node, DEBT_KEYS, CODE, field);
  return {
    asset: decodeAddress(req(m, "asset", field), CODE, `${field}.asset`),
    maxDebt: decodeI128(req(m, "max_debt", field), CODE, `${field}.max_debt`),
    minHealthBps: decodeU32(req(m, "min_health_bps", field), CODE, `${field}.min_health_bps`),
  };
}

/** The existing terms' decoded object together with the exact bytes it came from and their hash. */
export interface DecodedMandateParams {
  readonly params: MandateParams;
  readonly xdrHex: string;
  readonly hash: string;
}

export function decodeParams(xdrHex: string): DecodedMandateParams {
  const { node, bytes } = parseExactScVal(xdrHex, CODE);
  const top = decodeStruct(node, PARAM_KEYS, CODE, "params");
  const params: MandateParams = {
    version: decodeU32(req(top, "version", "params"), CODE, "version"),
    groupId: decodeBytes32(req(top, "group_id", "params"), CODE, "group_id"),
    networkId: decodeBytes32(req(top, "network_id", "params"), CODE, "network_id"),
    vault: decodeAddress(req(top, "vault", "params"), CODE, "vault"),
    authority: decodeAddress(req(top, "authority", "params"), CODE, "authority"),
    asset: decodeAddress(req(top, "asset", "params"), CODE, "asset"),
    members: decodeVec(req(top, "members", "params"), CODE, "members").map((item, i) => decodeAddress(item, CODE, `members[${i}]`)),
    pools: decodeVec(req(top, "pools", "params"), CODE, "pools").map((item, i) => decodePool(item, `pools[${i}]`)),
    debt: decodeDebt(req(top, "debt", "params"), "debt"),
    minLiquidBps: decodeU32(req(top, "min_liquid_bps", "params"), CODE, "min_liquid_bps"),
    maxAction: decodeI128(req(top, "max_action", "params"), CODE, "max_action"),
    maxPeriodSpend: decodeI128(req(top, "max_period_spend", "params"), CODE, "max_period_spend"),
    periodSecs: decodeU64(req(top, "period_secs", "params"), CODE, "period_secs"),
    agentBudget: decodeI128(req(top, "agent_budget", "params"), CODE, "agent_budget"),
    agent: decodeAddress(req(top, "agent", "params"), CODE, "agent"),
    agentExpiresAt: decodeU64(req(top, "agent_expires_at", "params"), CODE, "agent_expires_at"),
    oracleMaxAge: decodeU64(req(top, "oracle_max_age", "params"), CODE, "oracle_max_age"),
    oracleMaxDevBps: decodeU32(req(top, "oracle_max_dev_bps", "params"), CODE, "oracle_max_dev_bps"),
    approvalDeadline: decodeU64(req(top, "approval_deadline", "params"), CODE, "approval_deadline"),
    expiresAt: decodeU64(req(top, "expires_at", "params"), CODE, "expires_at"),
    termsHash: decodeBytes32(req(top, "terms_hash", "params"), CODE, "terms_hash"),
  };
  // Re-encoding proves canonical map order and strict member/pool address ordering.
  let reencoded: string;
  try {
    reencoded = paramsToScVal(params).toXDR("hex");
  } catch {
    throw new Refusal(CODE, { field: "params" });
  }
  if (reencoded !== xdrHex) throw new Refusal(CODE, { reason: "noncanonical" });
  return { params, xdrHex, hash: createHash("sha256").update(bytes).digest("hex") };
}
