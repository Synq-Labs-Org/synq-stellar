// Synthetic addresses, hashes and terms for local tests. Nothing here is a deployed contract or a real account.
import { StrKey } from "@stellar/stellar-sdk";
import {
  createAssetMandateParams, type AssetLimitTerms, type AssetMandateParams, type AssetMandateParamsInput,
  type AssetPoolRule, type AssetPriceTerms, type AssetPriceTermsInput,
} from "../src/index.ts";

export const UNIT = 10_000_000n;
export const NOW = 1_800_000_000n;
export const DAY = 86_400n;

export const account = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
export const contract = (n: number): string => StrKey.encodeContract(Buffer.alloc(32, n));
export const bytes32 = (n: number): string => n.toString(16).padStart(2, "0").repeat(32);

export const USDC = contract(12);
export const XLM = contract(13);
export const VAULT = contract(10);
export const AUTHORITY = contract(11);
export const POOL_A = contract(20);
export const POOL_B = contract(21);
export const PAYEE = contract(30);
export const AGENT = account(99);
export const MEMBERS = [account(40), account(41), account(42)] as const;

export const ZERO_TERMS: AssetLimitTerms = {
  maxAction: 0n, maxPeriodSpend: 0n, agentBudget: 0n, minLiquidBps: 0, expenseMaxOp: 0n, expenseMaxPeriod: 0n,
};
export const LIMIT: AssetLimitTerms = {
  maxAction: 1_000n * UNIT, maxPeriodSpend: 500n * UNIT, agentBudget: 2_000n * UNIT, minLiquidBps: 2_000,
  expenseMaxOp: 50n * UNIT, expenseMaxPeriod: 100n * UNIT,
};

export function cap(bps: number, amount: bigint) {
  return { bps, amount };
}

export function priceInput(over: Partial<AssetPriceTermsInput> = {}): AssetPriceTermsInput {
  return {
    reflectorMaxAge: 600n, xlmMaxAge: 14_400n, usdcMaxAge: 90_000n, maxDivergenceBps: 200, haircutBps: 200,
    minRate: 10_000_000n, maxRate: 100_000_000n, op: cap(200, 500n * UNIT), member: cap(300, 750n * UNIT),
    period: cap(500, 1_000n * UNIT), lifeBps: 1_500, xlmMinBps: 100, xlmMaxBps: 9_000, ...over,
  };
}

export function completePrice(over: Partial<AssetPriceTerms> = {}): AssetPriceTerms {
  return { ...priceInput(), pricedDeposit: false, ...over };
}

export function poolRule(pool: string, asset: 0 | 1, over: Partial<AssetPoolRule> = {}): AssetPoolRule {
  return { pool, asset, wasmHash: bytes32(90 + asset), maxExposureBps: 8_000, ...over };
}

export function baseInput(over: Partial<AssetMandateParamsInput> = {}): AssetMandateParamsInput {
  return {
    version: 1, groupId: bytes32(1), networkId: bytes32(2), vault: VAULT, authority: AUTHORITY, mode: "USDC_ONLY",
    usdc: USDC, xlm: XLM, members: [...MEMBERS], assets: [LIMIT, ZERO_TERMS],
    pools: [poolRule(POOL_A, 0)], price: [], expensePayee: [PAYEE], periodSecs: DAY,
    agent: AGENT, agentExpiresAt: NOW + 30n * DAY, approvalDeadline: NOW + DAY, expiresAt: NOW + 90n * DAY,
    termsHash: bytes32(7), ...over,
  };
}

export function baseParams(over: Partial<AssetMandateParamsInput> = {}): AssetMandateParams {
  return createAssetMandateParams(baseInput(over));
}

export function xlmParams(over: Partial<AssetMandateParamsInput> = {}): AssetMandateParams {
  return baseParams({ mode: "XLM_ONLY", assets: [ZERO_TERMS, LIMIT], pools: [poolRule(POOL_A, 1)], ...over });
}

export function mixedInput(over: Partial<AssetMandateParamsInput> = {}): AssetMandateParamsInput {
  return baseInput({
    mode: "MIXED", assets: [LIMIT, LIMIT], pools: [poolRule(POOL_A, 0), poolRule(POOL_A, 1), poolRule(POOL_B, 0)],
    price: [priceInput()], ...over,
  });
}

export function mixedParams(over: Partial<AssetMandateParamsInput> = {}): AssetMandateParams {
  return createAssetMandateParams(mixedInput(over));
}

/** Deep clone with plain JSON conversion for bigint, matching the shared vector files. */
export function toWire(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item)));
}
