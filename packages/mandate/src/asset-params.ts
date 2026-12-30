/**
 * The new asset-group mandate terms (`Params` of `contracts/asset-mandate`, docs/ASSET_VAULT.md section 7.1).
 * These sit beside the existing `MandateParams` (params.ts), which is untouched. Encoding is the canonical Soroban
 * XDR of the Rust struct: a map with sorted symbol keys, so sha256 of those bytes is the mandate hash and every
 * decoded object re-encodes to the exact bytes it came from.
 */
import { createHash } from "node:crypto";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { I128_MAX, Refusal } from "@sync-stellar/domain";
import { REVIEWED_COINS } from "@sync-stellar/schemas/coins";
import { compareAddresses } from "./address.ts";
import {
  U32_MAX, U64_MAX, decodeAddress, decodeBool, decodeBytes32, decodeI128, decodeStruct, decodeU32, decodeU64,
  decodeVec, parseExactScVal, sortedKeys, type ScValNode,
} from "./xdr-decode.ts";

/** EURC_ONLY is the contract's one-coin mode (code 0, the same as USDC_ONLY) with the reviewed EURC contract in the `usdc` field. */
export type AssetMode = "USDC_ONLY" | "XLM_ONLY" | "MIXED" | "EURC_ONLY";
export type AssetIndex = 0 | 1;
export const ASSET_USDC: AssetIndex = 0;
export const ASSET_XLM: AssetIndex = 1;
export const ASSET_MODE_CODE = { USDC_ONLY: 0, XLM_ONLY: 1, MIXED: 2, EURC_ONLY: 0 } as const;
export const MODE_OF_CODE: Readonly<Record<number, AssetMode>> = { 0: "USDC_ONLY", 1: "XLM_ONLY", 2: "MIXED" };
/** The one coin that turns contract mode 0 into a euro group. */
const EURC_CONTRACT = REVIEWED_COINS.EURC.contract;

export const MAX_ASSET_MEMBERS = 16;
export const MAX_POOLS_PER_ASSET = 2;
export const MAX_POOLS = 4;
export const MAX_EXPOSURE_BPS = 10_000;
export const MIN_PERIOD_SECS = 86_400n;
export const MAX_REFLECTOR_AGE = 600n;
export const MAX_CHAINLINK_XLM_AGE = 14_400n;
export const MAX_CHAINLINK_USDC_AGE = 90_000n;
export const MAX_DIVERGENCE_BPS = 200;
export const MIN_HAIRCUT_BPS = 200;
export const MAX_HAIRCUT_BPS = 2_000;
export const MAX_PRICED_PERIOD_BPS = 1_000;
export const MAX_PRICED_LIFE_BPS = 2_000;
/** The priced one-asset deposit is off unless both the deployment and these terms say otherwise. */
export const DEFAULT_PRICED_DEPOSIT = false;

/** Limit terms for one asset. In a one-asset mode the other asset's entry is all zeros. */
export interface AssetLimitTerms {
  readonly maxAction: bigint;
  readonly maxPeriodSpend: bigint;
  readonly agentBudget: bigint;
  readonly minLiquidBps: number;
  readonly expenseMaxOp: bigint;
  readonly expenseMaxPeriod: bigint;
}

/** One rule and one position: the same pool may appear once per asset. */
export interface AssetPoolRule {
  readonly pool: string;
  readonly wasmHash: string;
  readonly asset: AssetIndex;
  readonly maxExposureBps: number;
}

export interface AssetCap {
  readonly bps: number;
  readonly amount: bigint;
}

export interface AssetPriceTerms {
  readonly reflectorMaxAge: bigint;
  readonly xlmMaxAge: bigint;
  readonly usdcMaxAge: bigint;
  readonly maxDivergenceBps: number;
  readonly haircutBps: number;
  /** USDC per XLM, scaled by 1e7. */
  readonly minRate: bigint;
  readonly maxRate: bigint;
  /** Off by default: only true when the members opt in explicitly. */
  readonly pricedDeposit: boolean;
  readonly op: AssetCap;
  readonly member: AssetCap;
  readonly period: AssetCap;
  readonly lifeBps: number;
  readonly xlmMinBps: number;
  readonly xlmMaxBps: number;
}

export interface AssetMandateParams {
  readonly schema: 1;
  readonly version: number;
  readonly groupId: string;
  readonly networkId: string;
  readonly vault: string;
  readonly authority: string;
  readonly mode: AssetMode;
  readonly usdc: string;
  readonly xlm: string;
  readonly members: readonly string[];
  /** Exactly two entries, `[USDC, XLM]`. */
  readonly assets: readonly [AssetLimitTerms, AssetLimitTerms];
  /** At most four, strictly ascending by `(pool, asset)`. */
  readonly pools: readonly AssetPoolRule[];
  /** Empty for a one-asset mode, exactly one for MIXED. */
  readonly price: readonly AssetPriceTerms[];
  /** Empty (no expense action) or one fixed payee. */
  readonly expensePayee: readonly string[];
  readonly periodSecs: bigint;
  readonly agent: string;
  readonly agentExpiresAt: bigint;
  readonly approvalDeadline: bigint;
  readonly expiresAt: bigint;
  readonly termsHash: string;
}

/** What `decodeAssetParams` returns: the decoded object, its exact canonical bytes and their hash. */
export interface DecodedAssetParams {
  readonly params: AssetMandateParams;
  readonly xdrHex: string;
  readonly hash: string;
}

export interface AssetValidationContext {
  /** Unix seconds. When given, all three times must be strictly in the future. */
  readonly now?: bigint;
  readonly networkId?: string;
  readonly vault?: string;
  readonly mode?: AssetMode;
  /** Address of the mandate contract, when known, so pools and payee can be checked against it. */
  readonly mandate?: string;
  /** For a first version: members must be exactly these founders (in any order; compared as sets). */
  readonly founders?: readonly string[];
}

const invalid = (field: string, reason?: string): Refusal =>
  new Refusal("ASSET_PARAMS_INVALID", reason === undefined ? { field } : { field, reason });
const badBinding = (field: string): Refusal => new Refusal("ASSET_PARAMS_BAD_BINDING", { field });

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function checkKnownKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(field === "" ? key : `${field}.${key}`, "unknown field");
  }
}
const TOP_KEYS = [
  "schema", "version", "groupId", "networkId", "vault", "authority", "mode", "usdc", "xlm", "members", "assets",
  "pools", "price", "expensePayee", "periodSecs", "agent", "agentExpiresAt", "approvalDeadline", "expiresAt", "termsHash",
] as const;
const LIMIT_FIELDS = ["maxAction", "maxPeriodSpend", "agentBudget", "minLiquidBps", "expenseMaxOp", "expenseMaxPeriod"] as const;
const POOL_FIELDS = ["pool", "wasmHash", "asset", "maxExposureBps"] as const;
const CAP_FIELDS = ["bps", "amount"] as const;
const PRICE_FIELDS = [
  "reflectorMaxAge", "xlmMaxAge", "usdcMaxAge", "maxDivergenceBps", "haircutBps", "minRate", "maxRate",
  "pricedDeposit", "op", "member", "period", "lifeBps", "xlmMinBps", "xlmMaxBps",
] as const;

function checkU32(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > U32_MAX) throw invalid(field, "u32");
  return value;
}
function checkU64(value: unknown, field: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) throw invalid(field, "u64");
  return value;
}
function checkI128(value: unknown, field: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > I128_MAX) throw invalid(field, "i128");
  return value;
}
function checkBool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw invalid(field, "bool");
  return value;
}
function checkBytes32(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw invalid(field, "bytes32");
  return value;
}
function checkAddress(value: unknown, field: string): string {
  if (typeof value !== "string" || !(StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))) {
    throw invalid(field, "address");
  }
  return value;
}
function checkContract(value: unknown, field: string): string {
  if (typeof value !== "string" || !StrKey.isValidContract(value)) throw invalid(field, "contract address");
  return value;
}
function checkAccount(value: unknown, field: string): string {
  if (typeof value !== "string" || !StrKey.isValidEd25519PublicKey(value)) throw invalid(field, "account address");
  return value;
}
function compareOrInvalid(a: string, b: string, field: string): number {
  try {
    return compareAddresses(a, b);
  } catch {
    throw invalid(field, "address order");
  }
}

function checkAssetLimitTerms(value: unknown, field: string): AssetLimitTerms {
  if (!isObject(value)) throw invalid(field);
  checkKnownKeys(value, LIMIT_FIELDS, field);
  const minLiquidBps = checkU32(value.minLiquidBps, `${field}.minLiquidBps`);
  if (minLiquidBps > 10_000) throw invalid(`${field}.minLiquidBps`, "above 10000 bps");
  return {
    maxAction: checkI128(value.maxAction, `${field}.maxAction`),
    maxPeriodSpend: checkI128(value.maxPeriodSpend, `${field}.maxPeriodSpend`),
    agentBudget: checkI128(value.agentBudget, `${field}.agentBudget`),
    minLiquidBps,
    expenseMaxOp: checkI128(value.expenseMaxOp, `${field}.expenseMaxOp`),
    expenseMaxPeriod: checkI128(value.expenseMaxPeriod, `${field}.expenseMaxPeriod`),
  };
}

function allZero(t: AssetLimitTerms): boolean {
  return t.maxAction === 0n && t.maxPeriodSpend === 0n && t.agentBudget === 0n && t.minLiquidBps === 0
    && t.expenseMaxOp === 0n && t.expenseMaxPeriod === 0n;
}

function checkPoolRule(value: unknown, field: string, mode: AssetMode): AssetPoolRule {
  if (!isObject(value)) throw invalid(field);
  checkKnownKeys(value, POOL_FIELDS, field);
  const asset = value.asset;
  if (asset !== 0 && asset !== 1) throw invalid(`${field}.asset`, "asset index");
  if (!allowsAsset(mode, asset)) throw invalid(`${field}.asset`, "not allowed by mode");
  const maxExposureBps = checkU32(value.maxExposureBps, `${field}.maxExposureBps`);
  if (maxExposureBps === 0 || maxExposureBps > MAX_EXPOSURE_BPS) throw invalid(`${field}.maxExposureBps`);
  return {
    pool: checkContract(value.pool, `${field}.pool`),
    wasmHash: checkBytes32(value.wasmHash, `${field}.wasmHash`),
    asset,
    maxExposureBps,
  };
}

function checkCap(value: unknown, field: string): AssetCap {
  if (!isObject(value)) throw invalid(field);
  checkKnownKeys(value, CAP_FIELDS, field);
  const bps = checkU32(value.bps, `${field}.bps`);
  if (bps > MAX_EXPOSURE_BPS) throw invalid(`${field}.bps`);
  return { bps, amount: checkI128(value.amount, `${field}.amount`) };
}

function checkPriceTerms(value: unknown, field: string): AssetPriceTerms {
  if (!isObject(value)) throw invalid(field);
  checkKnownKeys(value, PRICE_FIELDS, field);
  const reflectorMaxAge = checkU64(value.reflectorMaxAge, `${field}.reflectorMaxAge`);
  const xlmMaxAge = checkU64(value.xlmMaxAge, `${field}.xlmMaxAge`);
  const usdcMaxAge = checkU64(value.usdcMaxAge, `${field}.usdcMaxAge`);
  if (reflectorMaxAge > MAX_REFLECTOR_AGE) throw invalid(`${field}.reflectorMaxAge`);
  if (xlmMaxAge > MAX_CHAINLINK_XLM_AGE) throw invalid(`${field}.xlmMaxAge`);
  if (usdcMaxAge > MAX_CHAINLINK_USDC_AGE) throw invalid(`${field}.usdcMaxAge`);
  const maxDivergenceBps = checkU32(value.maxDivergenceBps, `${field}.maxDivergenceBps`);
  if (maxDivergenceBps > MAX_DIVERGENCE_BPS) throw invalid(`${field}.maxDivergenceBps`);
  const haircutBps = checkU32(value.haircutBps, `${field}.haircutBps`);
  if (haircutBps < MIN_HAIRCUT_BPS || haircutBps > MAX_HAIRCUT_BPS) throw invalid(`${field}.haircutBps`);
  const minRate = checkI128(value.minRate, `${field}.minRate`);
  const maxRate = checkI128(value.maxRate, `${field}.maxRate`);
  if (minRate <= 0n || minRate >= maxRate) throw invalid(`${field}.minRate`, "require 0 < minRate < maxRate");
  const pricedDeposit = checkBool(value.pricedDeposit, `${field}.pricedDeposit`);
  const op = checkCap(value.op, `${field}.op`);
  const member = checkCap(value.member, `${field}.member`);
  const period = checkCap(value.period, `${field}.period`);
  const lifeBps = checkU32(value.lifeBps, `${field}.lifeBps`);
  const xlmMinBps = checkU32(value.xlmMinBps, `${field}.xlmMinBps`);
  const xlmMaxBps = checkU32(value.xlmMaxBps, `${field}.xlmMaxBps`);
  if (op.bps > member.bps || member.bps > period.bps) throw invalid(`${field}.op`, "require op <= member <= period bps");
  if (op.amount > member.amount || member.amount > period.amount) throw invalid(`${field}.op`, "require op <= member <= period amount");
  if (period.bps > MAX_PRICED_PERIOD_BPS) throw invalid(`${field}.period.bps`);
  if (lifeBps < period.bps || lifeBps > MAX_PRICED_LIFE_BPS) throw invalid(`${field}.lifeBps`);
  if (xlmMinBps > xlmMaxBps || xlmMaxBps > 10_000) throw invalid(`${field}.xlmMaxBps`);
  return {
    reflectorMaxAge, xlmMaxAge, usdcMaxAge, maxDivergenceBps, haircutBps, minRate, maxRate, pricedDeposit,
    op, member, period, lifeBps, xlmMinBps, xlmMaxBps,
  };
}

export function allowsAsset(mode: AssetMode, asset: AssetIndex): boolean {
  return mode === "MIXED" || (mode === "XLM_ONLY" ? asset === ASSET_XLM : asset === ASSET_USDC);
}

/**
 * Checks every structural and static rule of docs/ASSET_VAULT.md section 7.1. With a context it also checks the
 * bindings and that the three times are in the future. Refuses with `ASSET_PARAMS_INVALID` or `ASSET_PARAMS_BAD_BINDING`.
 */
export function validateAssetParams(input: AssetMandateParams, context: AssetValidationContext = {}): void {
  if (!isObject(input)) throw invalid("params");
  const p = input as unknown as Record<string, unknown>;
  checkKnownKeys(p, TOP_KEYS, "params");
  if (p.schema !== 1) throw invalid("schema");
  const version = checkU32(p.version, "version");
  if (version < 1) throw invalid("version");
  checkBytes32(p.groupId, "groupId");
  const networkId = checkBytes32(p.networkId, "networkId");
  const vault = checkContract(p.vault, "vault");
  const authority = checkContract(p.authority, "authority");
  const mode = p.mode;
  if (mode !== "USDC_ONLY" && mode !== "XLM_ONLY" && mode !== "MIXED" && mode !== "EURC_ONLY") throw invalid("mode");
  const usdc = checkContract(p.usdc, "usdc");
  const xlm = checkContract(p.xlm, "xlm");
  if (usdc === xlm) throw invalid("xlm", "usdc and xlm must differ");
  // The euro is in the first slot of a euro group and nowhere else: a two-coin vault's price would treat it as a dollar.
  if ((usdc === EURC_CONTRACT) !== (mode === "EURC_ONLY") || xlm === EURC_CONTRACT) throw invalid("usdc", "the euro coin belongs to a euro group only");

  if (!Array.isArray(p.members)) throw invalid("members");
  const members = p.members.map((m, i) => checkAddress(m, `members[${i}]`));
  if (members.length < 1 || members.length > MAX_ASSET_MEMBERS) throw invalid("members", "1 to 16");
  for (let i = 1; i < members.length; i++) {
    if (compareOrInvalid(members[i - 1]!, members[i]!, "members") >= 0) {
      throw invalid("members", "must be strictly ascending");
    }
  }

  if (!Array.isArray(p.assets) || p.assets.length !== 2) throw invalid("assets", "exactly two");
  const assets: [AssetLimitTerms, AssetLimitTerms] = [
    checkAssetLimitTerms(p.assets[0], "assets[0]"),
    checkAssetLimitTerms(p.assets[1], "assets[1]"),
  ];
  for (const asset of [ASSET_USDC, ASSET_XLM] as const) {
    if (!allowsAsset(mode, asset) && !allZero(assets[asset])) throw invalid(`assets[${asset}]`, "disallowed asset terms must be zero");
  }

  if (!Array.isArray(p.pools)) throw invalid("pools");
  if (p.pools.length > MAX_POOLS) throw invalid("pools", "at most four");
  const pools = p.pools.map((pool, i) => checkPoolRule(pool, `pools[${i}]`, mode));
  for (let i = 1; i < pools.length; i++) {
    const previous = pools[i - 1]!;
    const current = pools[i]!;
    const cmp = compareOrInvalid(previous.pool, current.pool, "pools");
    if (cmp > 0 || (cmp === 0 && previous.asset >= current.asset)) {
      throw invalid("pools", "must be strictly ascending by (pool, asset)");
    }
  }
  for (const asset of [ASSET_USDC, ASSET_XLM] as const) {
    if (pools.filter((pool) => pool.asset === asset).length > MAX_POOLS_PER_ASSET) {
      throw invalid("pools", "at most two per asset");
    }
  }
  const forbiddenContracts = new Set([vault, authority, usdc, xlm, ...(context.mandate === undefined ? [] : [context.mandate])]);
  const poolAddresses = new Set(pools.map((pool) => pool.pool));
  for (const [i, pool] of pools.entries()) {
    if (forbiddenContracts.has(pool.pool)) throw invalid(`pools[${i}].pool`, "forbidden pool");
  }

  if (!Array.isArray(p.price)) throw invalid("price");
  if (mode === "MIXED") {
    if (p.price.length !== 1) throw invalid("price", "MIXED requires exactly one price terms entry");
  } else if (p.price.length !== 0) {
    throw invalid("price", "one-asset mode has no price terms");
  }
  p.price.forEach((entry, i) => checkPriceTerms(entry, `price[${i}]`));

  if (!Array.isArray(p.expensePayee)) throw invalid("expensePayee");
  if (p.expensePayee.length > 1) throw invalid("expensePayee", "none or one");
  const payees = p.expensePayee.map((payee, i) => checkAddress(payee, `expensePayee[${i}]`));

  const periodSecs = checkU64(p.periodSecs, "periodSecs");
  if (periodSecs < MIN_PERIOD_SECS) throw invalid("periodSecs", "at least one day");
  const agent = checkAccount(p.agent, "agent");
  const agentExpiresAt = checkU64(p.agentExpiresAt, "agentExpiresAt");
  const approvalDeadline = checkU64(p.approvalDeadline, "approvalDeadline");
  const expiresAt = checkU64(p.expiresAt, "expiresAt");
  checkBytes32(p.termsHash, "termsHash");

  if (agent === vault || agent === authority || agent === usdc || agent === xlm || members.includes(agent) || poolAddresses.has(agent)) {
    throw invalid("agent", "agent must be an account and not a member, contract, token, pool or payee");
  }
  for (const [i, payee] of payees.entries()) {
    if (payee === vault || payee === authority || payee === usdc || payee === xlm || payee === agent || poolAddresses.has(payee)) {
      throw invalid(`expensePayee[${i}]`, "forbidden payee");
    }
    if (context.mandate !== undefined && payee === context.mandate) throw invalid(`expensePayee[${i}]`, "forbidden payee");
  }

  // Bindings (BadBinding in the contract).
  if (context.networkId !== undefined && networkId !== context.networkId) throw badBinding("networkId");
  if (context.vault !== undefined && vault !== context.vault) throw badBinding("vault");
  if (context.mode !== undefined && mode !== context.mode) throw badBinding("mode");
  if (context.mandate !== undefined) checkAddress(context.mandate, "mandate");
  if (context.founders !== undefined) {
    if (members.length !== context.founders.length) throw badBinding("members");
    for (let i = 0; i < members.length; i++) {
      if (members[i] !== context.founders[i]) throw badBinding("members");
    }
  }
  if (context.now !== undefined) {
    if (typeof context.now !== "bigint" || context.now < 0n) throw badBinding("now");
    if (approvalDeadline <= context.now) throw invalid("approvalDeadline", "must be in the future");
    if (agentExpiresAt <= context.now) throw invalid("agentExpiresAt", "must be in the future");
    if (expiresAt <= context.now) throw invalid("expiresAt", "must be in the future");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Builder: the priced-deposit switch is off unless explicitly turned on.

export interface AssetCapInput { readonly bps: number; readonly amount: bigint }
export interface AssetPriceTermsInput extends Omit<AssetPriceTerms, "pricedDeposit"> {
  readonly pricedDeposit?: boolean | undefined;
}
export interface AssetMandateParamsInput extends Omit<AssetMandateParams, "schema" | "price" | "expensePayee"> {
  readonly schema?: 1 | undefined;
  readonly price?: readonly AssetPriceTermsInput[] | undefined;
  readonly expensePayee?: readonly string[] | undefined;
}

export function createAssetMandateParams(input: AssetMandateParamsInput): AssetMandateParams {
  return {
    ...input,
    schema: input.schema ?? 1,
    expensePayee: [...(input.expensePayee ?? [])],
    price: (input.price ?? []).map((entry) => ({ ...entry, pricedDeposit: entry.pricedDeposit ?? DEFAULT_PRICED_DEPOSIT })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Canonical encoding and decoding.

const invalidEncodable = (field: string): Refusal => invalid(field, "not encodable");

function u32(value: unknown, field: string): xdr.ScVal {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > U32_MAX) throw invalidEncodable(field);
  return xdr.ScVal.scvU32(value);
}
function u64(value: unknown, field: string): xdr.ScVal {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) throw invalidEncodable(field);
  return xdr.ScVal.scvU64(value);
}
function i128(value: unknown, field: string): xdr.ScVal {
  if (typeof value !== "bigint" || value < 0n || value > I128_MAX) throw invalidEncodable(field);
  return xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: value >> 64n, lo: value & 0xffffffffffffffffn }));
}
function bytes32(value: unknown, field: string): xdr.ScVal {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw invalidEncodable(field);
  return xdr.ScVal.scvBytes(Buffer.from(value, "hex"));
}
function address(value: unknown, field: string): xdr.ScVal {
  if (typeof value !== "string") throw invalidEncodable(field);
  try {
    compareAddresses(value, value);
    return new Address(value).toScVal();
  } catch {
    throw invalidEncodable(field);
  }
}
function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(Object.keys(fields).sort().map((key) =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key]! })));
}
function vec(items: readonly xdr.ScVal[]): xdr.ScVal {
  return xdr.ScVal.scvVec([...items]);
}

function limitToScVal(t: AssetLimitTerms): xdr.ScVal {
  return struct({
    max_action: i128(t.maxAction, "maxAction"),
    max_period_spend: i128(t.maxPeriodSpend, "maxPeriodSpend"),
    agent_budget: i128(t.agentBudget, "agentBudget"),
    min_liquid_bps: u32(t.minLiquidBps, "minLiquidBps"),
    expense_max_op: i128(t.expenseMaxOp, "expenseMaxOp"),
    expense_max_period: i128(t.expenseMaxPeriod, "expenseMaxPeriod"),
  });
}
function poolToScVal(p: AssetPoolRule): xdr.ScVal {
  return struct({
    pool: address(p.pool, "pool"),
    wasm_hash: bytes32(p.wasmHash, "wasmHash"),
    asset: u32(p.asset, "asset"),
    max_exposure_bps: u32(p.maxExposureBps, "maxExposureBps"),
  });
}
function capToScVal(c: AssetCap, field: string): xdr.ScVal {
  return struct({ bps: u32(c.bps, `${field}.bps`), amount: i128(c.amount, `${field}.amount`) });
}
function priceToScVal(p: AssetPriceTerms): xdr.ScVal {
  return struct({
    reflector_max_age: u64(p.reflectorMaxAge, "reflectorMaxAge"),
    xlm_max_age: u64(p.xlmMaxAge, "xlmMaxAge"),
    usdc_max_age: u64(p.usdcMaxAge, "usdcMaxAge"),
    max_divergence_bps: u32(p.maxDivergenceBps, "maxDivergenceBps"),
    haircut_bps: u32(p.haircutBps, "haircutBps"),
    min_rate: i128(p.minRate, "minRate"),
    max_rate: i128(p.maxRate, "maxRate"),
    priced_deposit: xdr.ScVal.scvBool(p.pricedDeposit),
    op: capToScVal(p.op, "op"),
    member: capToScVal(p.member, "member"),
    period: capToScVal(p.period, "period"),
    life_bps: u32(p.lifeBps, "lifeBps"),
    xlm_min_bps: u32(p.xlmMinBps, "xlmMinBps"),
    xlm_max_bps: u32(p.xlmMaxBps, "xlmMaxBps"),
  });
}

/** `ScVal` of a validated `AssetMandateParams`, without encoding it. */
export function assetParamsToScVal(params: AssetMandateParams): xdr.ScVal {
  validateAssetParams(params);
  const price = params.price.map(priceToScVal);
  return struct({
    schema: u32(params.schema, "schema"),
    version: u32(params.version, "version"),
    group_id: bytes32(params.groupId, "groupId"),
    network_id: bytes32(params.networkId, "networkId"),
    vault: address(params.vault, "vault"),
    authority: address(params.authority, "authority"),
    mode: u32(ASSET_MODE_CODE[params.mode], "mode"),
    usdc: address(params.usdc, "usdc"),
    xlm: address(params.xlm, "xlm"),
    members: vec(params.members.map((m) => address(m, "members"))),
    assets: vec([limitToScVal(params.assets[0]), limitToScVal(params.assets[1])]),
    pools: vec(params.pools.map(poolToScVal)),
    price: vec(price),
    expense_payee: vec(params.expensePayee.map((p) => address(p, "expensePayee"))),
    period_secs: u64(params.periodSecs, "periodSecs"),
    agent: address(params.agent, "agent"),
    agent_expires_at: u64(params.agentExpiresAt, "agentExpiresAt"),
    approval_deadline: u64(params.approvalDeadline, "approvalDeadline"),
    expires_at: u64(params.expiresAt, "expiresAt"),
    terms_hash: bytes32(params.termsHash, "termsHash"),
  });
}

/** Strict encoding: validates every term, refuses anything non-canonical, and hashes the exact XDR bytes. */
export function encodeAssetParams(params: AssetMandateParams): { xdrHex: string; hash: string } {
  validateAssetParams(params);
  const bytes = assetParamsToScVal(params).toXDR();
  return { xdrHex: Buffer.from(bytes).toString("hex"), hash: createHash("sha256").update(bytes).digest("hex") };
}

const PARAM_KEYS = sortedKeys({
  schema: 0, version: 0, group_id: 0, network_id: 0, vault: 0, authority: 0, mode: 0, usdc: 0, xlm: 0,
  members: 0, assets: 0, pools: 0, price: 0, expense_payee: 0, period_secs: 0, agent: 0, agent_expires_at: 0,
  approval_deadline: 0, expires_at: 0, terms_hash: 0,
});
const LIMIT_KEYS = sortedKeys({
  max_action: 0, max_period_spend: 0, agent_budget: 0, min_liquid_bps: 0, expense_max_op: 0, expense_max_period: 0,
});
const POOL_KEYS = sortedKeys({ pool: 0, wasm_hash: 0, asset: 0, max_exposure_bps: 0 });
const CAP_KEYS = sortedKeys({ bps: 0, amount: 0 });
const PRICE_KEYS = sortedKeys({
  reflector_max_age: 0, xlm_max_age: 0, usdc_max_age: 0, max_divergence_bps: 0, haircut_bps: 0, min_rate: 0,
  max_rate: 0, priced_deposit: 0, op: 0, member: 0, period: 0, life_bps: 0, xlm_min_bps: 0, xlm_max_bps: 0,
});

function fields(node: ScValNode | undefined, keys: readonly string[], field: string): Map<string, ScValNode> {
  return decodeStruct(node, keys, "ASSET_PARAMS_NOT_CANONICAL", field);
}
function req(map: Map<string, ScValNode>, key: string, parent: string): ScValNode {
  const value = map.get(key);
  if (!value) throw new Refusal("ASSET_PARAMS_NOT_CANONICAL", { field: `${parent}.${key}` });
  return value;
}
function decodeLimit(node: ScValNode, field: string): AssetLimitTerms {
  const m = fields(node, LIMIT_KEYS, field);
  return {
    maxAction: decodeI128(req(m, "max_action", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.max_action`),
    maxPeriodSpend: decodeI128(req(m, "max_period_spend", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.max_period_spend`),
    agentBudget: decodeI128(req(m, "agent_budget", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.agent_budget`),
    minLiquidBps: decodeU32(req(m, "min_liquid_bps", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.min_liquid_bps`),
    expenseMaxOp: decodeI128(req(m, "expense_max_op", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.expense_max_op`),
    expenseMaxPeriod: decodeI128(req(m, "expense_max_period", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.expense_max_period`),
  };
}
function decodePool(node: ScValNode, field: string): AssetPoolRule {
  const m = fields(node, POOL_KEYS, field);
  const asset = decodeU32(req(m, "asset", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.asset`);
  if (asset !== 0 && asset !== 1) throw new Refusal("ASSET_PARAMS_NOT_CANONICAL", { field: `${field}.asset` });
  return {
    pool: decodeAddress(req(m, "pool", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.pool`),
    wasmHash: decodeBytes32(req(m, "wasm_hash", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.wasm_hash`),
    asset,
    maxExposureBps: decodeU32(req(m, "max_exposure_bps", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.max_exposure_bps`),
  };
}
function decodeCap(node: ScValNode, field: string): AssetCap {
  const m = fields(node, CAP_KEYS, field);
  return {
    bps: decodeU32(req(m, "bps", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.bps`),
    amount: decodeI128(req(m, "amount", field), "ASSET_PARAMS_NOT_CANONICAL", `${field}.amount`),
  };
}
function decodePrice(node: ScValNode, field: string): AssetPriceTerms {
  const m = fields(node, PRICE_KEYS, field);
  const code = "ASSET_PARAMS_NOT_CANONICAL";
  return {
    reflectorMaxAge: decodeU64(req(m, "reflector_max_age", field), code, `${field}.reflector_max_age`),
    xlmMaxAge: decodeU64(req(m, "xlm_max_age", field), code, `${field}.xlm_max_age`),
    usdcMaxAge: decodeU64(req(m, "usdc_max_age", field), code, `${field}.usdc_max_age`),
    maxDivergenceBps: decodeU32(req(m, "max_divergence_bps", field), code, `${field}.max_divergence_bps`),
    haircutBps: decodeU32(req(m, "haircut_bps", field), code, `${field}.haircut_bps`),
    minRate: decodeI128(req(m, "min_rate", field), code, `${field}.min_rate`),
    maxRate: decodeI128(req(m, "max_rate", field), code, `${field}.max_rate`),
    pricedDeposit: decodeBool(req(m, "priced_deposit", field), code, `${field}.priced_deposit`),
    op: decodeCap(req(m, "op", field), `${field}.op`),
    member: decodeCap(req(m, "member", field), `${field}.member`),
    period: decodeCap(req(m, "period", field), `${field}.period`),
    lifeBps: decodeU32(req(m, "life_bps", field), code, `${field}.life_bps`),
    xlmMinBps: decodeU32(req(m, "xlm_min_bps", field), code, `${field}.xlm_min_bps`),
    xlmMaxBps: decodeU32(req(m, "xlm_max_bps", field), code, `${field}.xlm_max_bps`),
  };
}

/**
 * Strict decoding. Accepts exactly the canonical bytes this module (and the Rust contract) encode: one ScVal, map
 * keys in sorted byte order with no extras or duplicates, all bytes round-trip, all static terms valid. The
 * returned object re-encodes to the same bytes and `hash = sha256(bytes)`.
 */
export function decodeAssetParams(xdrHex: string): DecodedAssetParams {
  const { node, bytes } = parseExactScVal(xdrHex, "ASSET_PARAMS_NOT_CANONICAL");
  const code = "ASSET_PARAMS_NOT_CANONICAL";
  const top = fields(node, PARAM_KEYS, "params");
  const schema = decodeU32(req(top, "schema", "params"), code, "schema");
  if (schema !== 1) throw new Refusal(code, { field: "schema" });
  const modeCode = decodeU32(req(top, "mode", "params"), code, "mode");
  const first = decodeAddress(req(top, "usdc", "params"), code, "usdc");
  const mode: AssetMode | undefined = modeCode === 0 && first === EURC_CONTRACT ? "EURC_ONLY" : MODE_OF_CODE[modeCode];
  if (mode === undefined) throw new Refusal(code, { field: "mode" });
  const members = decodeVec(req(top, "members", "params"), code, "members").map((item, i) => decodeAddress(item, code, `members[${i}]`));
  const assetsNodes = decodeVec(req(top, "assets", "params"), code, "assets");
  if (assetsNodes.length !== 2) throw new Refusal(code, { field: "assets" });
  const assets: [AssetLimitTerms, AssetLimitTerms] = [
    decodeLimit(assetsNodes[0]!, "assets[0]"),
    decodeLimit(assetsNodes[1]!, "assets[1]"),
  ];
  const pools = decodeVec(req(top, "pools", "params"), code, "pools").map((item, i) => decodePool(item, `pools[${i}]`));
  const price = decodeVec(req(top, "price", "params"), code, "price").map((item, i) => decodePrice(item, `price[${i}]`));
  const expensePayee = decodeVec(req(top, "expense_payee", "params"), code, "expense_payee")
    .map((item, i) => decodeAddress(item, code, `expensePayee[${i}]`));
  const params: AssetMandateParams = {
    schema: 1,
    version: decodeU32(req(top, "version", "params"), code, "version"),
    groupId: decodeBytes32(req(top, "group_id", "params"), code, "group_id"),
    networkId: decodeBytes32(req(top, "network_id", "params"), code, "network_id"),
    vault: decodeAddress(req(top, "vault", "params"), code, "vault"),
    authority: decodeAddress(req(top, "authority", "params"), code, "authority"),
    mode,
    usdc: first,
    xlm: decodeAddress(req(top, "xlm", "params"), code, "xlm"),
    members,
    assets,
    pools,
    price,
    expensePayee,
    periodSecs: decodeU64(req(top, "period_secs", "params"), code, "period_secs"),
    agent: decodeAddress(req(top, "agent", "params"), code, "agent"),
    agentExpiresAt: decodeU64(req(top, "agent_expires_at", "params"), code, "agent_expires_at"),
    approvalDeadline: decodeU64(req(top, "approval_deadline", "params"), code, "approval_deadline"),
    expiresAt: decodeU64(req(top, "expires_at", "params"), code, "expires_at"),
    termsHash: decodeBytes32(req(top, "terms_hash", "params"), code, "terms_hash"),
  };
  validateAssetParams(params);
  // The decoded object must reproduce the exact bytes; this also proves canonical member/pool ordering after decode.
  let reencoded: string;
  try {
    reencoded = assetParamsToScVal(params).toXDR("hex");
  } catch {
    throw new Refusal(code, { field: "params" });
  }
  if (reencoded !== xdrHex) throw new Refusal(code, { reason: "noncanonical" });
  return { params, xdrHex, hash: createHash("sha256").update(bytes).digest("hex") };
}

/** True only for a value produced by `createAssetMandateParams` or decoded with the exact canonical shape. */
export function isAssetIndex(value: unknown): value is AssetIndex {
  return value === 0 || value === 1;
}
