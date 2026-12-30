/**
 * Shared encoding vectors for the new asset-mandate terms, written to packages/mandate/vectors/asset-params.json for
 * the Rust tests to replay. Regenerate with:
 *   UPDATE_VECTORS=1 pnpm exec vitest run packages/mandate/test/asset-vectors.test.ts
 * Amounts are decimal strings in JSON. All addresses and hashes are synthetic.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  assetParamsToScVal, createAssetMandateParams, decodeAssetParams, encodeAssetParams, type AssetMandateParams,
} from "../src/index.ts";
import {
  AUTHORITY, LIMIT, MEMBERS, NOW, PAYEE, POOL_A, POOL_B, USDC, VAULT, XLM, ZERO_TERMS, account,
  baseParams, bytes32, cap, completePrice, contract, mixedParams, poolRule, priceInput, toWire, xlmParams,
} from "./asset-helpers.ts";

const DIRECTORY = new URL("../vectors/", import.meta.url);
const FILE = new URL("asset-params.json", DIRECTORY);
const BIGINT_KEYS = new Set([
  "maxAction", "maxPeriodSpend", "agentBudget", "expenseMaxOp", "expenseMaxPeriod", "reflectorMaxAge", "xlmMaxAge",
  "usdcMaxAge", "minRate", "maxRate", "amount", "periodSecs", "agentExpiresAt", "approvalDeadline", "expiresAt",
]);
const reviver = (key: string, value: unknown): unknown => (BIGINT_KEYS.has(key) && typeof value === "string" ? BigInt(value) : value);

const sixteen = Array.from({ length: 16 }, (_, i) => account(100 + i));
const manyMembers = [...sixteen].sort();

const validCases: { name: string; note: string; params: AssetMandateParams }[] = [
  {
    name: "usdc-only-defaults",
    note: "USDC_ONLY; XLM terms all zero; no price; default priced-deposit switch absent",
    params: baseParams(),
  },
  {
    name: "usdc-only-no-payee",
    note: "No fixed expense payee: the lease has no EXPENSE action",
    params: baseParams({ expensePayee: [] }),
  },
  {
    name: "xlm-only",
    note: "XLM_ONLY; USDC terms all zero; two pools keyed by (pool, asset); no price",
    params: xlmParams({ pools: [poolRule(POOL_A, 1), poolRule(POOL_B, 1)] }),
  },
  {
    name: "mixed-priced-off-default",
    note: "MIXED with pricedDeposit omitted, so the builder sets it false; one pool appears once per asset",
    params: mixedParams(),
  },
  {
    name: "mixed-priced-on-recommended-caps",
    note: "MIXED, pricedDeposit true, recommended caps 2/3/5% per 24h (op/member/period,) life 15%, amounts 500/750/1000",
    params: mixedParams({ price: [priceInput({ pricedDeposit: true })] }),
  },
  {
    name: "mixed-priced-on-no-payee",
    note: "MIXED priced on with no expense payee; zero action/budget terms in one asset; no pools",
    params: mixedParams({
      expensePayee: [], pools: [],
      assets: [LIMIT, { ...LIMIT, maxAction: 0n, maxPeriodSpend: 0n, agentBudget: 0n, minLiquidBps: 0, expenseMaxOp: 0n, expenseMaxPeriod: 0n }],
      price: [priceInput({ pricedDeposit: true })],
    }),
  },
  {
    name: "boundaries",
    note: "Boundary values: version u32 max, 16 members, 2 pools per asset, u64/i128 boundaries, tightest/largest caps",
    params: createAssetMandateParams({
      version: 4_294_967_295,
      groupId: bytes32(0xa1), networkId: bytes32(0xb2), vault: VAULT, authority: AUTHORITY, mode: "MIXED",
      usdc: USDC, xlm: XLM, members: manyMembers,
      assets: [
        { maxAction: (1n << 127n) - 1n, maxPeriodSpend: 0n, agentBudget: 0n, minLiquidBps: 10_000, expenseMaxOp: 0n, expenseMaxPeriod: (1n << 127n) - 1n },
        { maxAction: 0n, maxPeriodSpend: (1n << 127n) - 1n, agentBudget: (1n << 127n) - 1n, minLiquidBps: 0, expenseMaxOp: (1n << 127n) - 1n, expenseMaxPeriod: 0n },
      ],
      pools: [poolRule(POOL_A, 0), poolRule(POOL_A, 1), poolRule(POOL_B, 0), poolRule(POOL_B, 1, { maxExposureBps: 10_000 })],
      price: [priceInput({
        reflectorMaxAge: 600n, xlmMaxAge: 14_400n, usdcMaxAge: 90_000n, maxDivergenceBps: 200, haircutBps: 2_000,
        minRate: 1n, maxRate: (1n << 127n) - 1n,
        op: cap(1_000, (1n << 127n) - 1n), member: cap(1_000, (1n << 127n) - 1n), period: cap(1_000, (1n << 127n) - 1n),
        lifeBps: 2_000, xlmMinBps: 10_000, xlmMaxBps: 10_000, pricedDeposit: true,
      })],
      expensePayee: [PAYEE], periodSecs: 86_400n, agent: account(200),
      agentExpiresAt: (1n << 64n) - 1n, approvalDeadline: NOW + 1n, expiresAt: (1n << 64n) - 1n, termsHash: bytes32(0xff),
    }),
  },
];

// Note: built explicitly above; no placeholder is kept.

const valid = validCases.map(({ name, note, params }) => {
  const { xdrHex, hash } = encodeAssetParams(params);
  return { name, note, params: toWire(params), xdrHex, hash };
});

const invalidEncode: { name: string; params: unknown; error: string }[] = [
  { name: "usdc-only-disallowed-asset-terms-nonzero", params: toWire({ ...baseParams(), assets: [LIMIT, LIMIT] }), error: "ASSET_PARAMS_INVALID" },
  { name: "usdc-only-price-present", params: toWire({ ...baseParams(), price: [completePrice()] }), error: "ASSET_PARAMS_INVALID" },
  { name: "mixed-no-price", params: toWire(mixedParams({ price: [] })), error: "ASSET_PARAMS_INVALID" },
  { name: "mixed-two-prices", params: toWire(mixedParams({ price: [priceInput(), priceInput()] })), error: "ASSET_PARAMS_INVALID" },
  { name: "pools-not-ascending", params: toWire(mixedParams({ pools: [poolRule(POOL_B, 0), poolRule(POOL_A, 0)] })), error: "ASSET_PARAMS_INVALID" },
  { name: "pools-same-pair-twice", params: toWire(mixedParams({ pools: [poolRule(POOL_A, 0), poolRule(POOL_A, 0)] })), error: "ASSET_PARAMS_INVALID" },
  { name: "pools-three-of-one-asset", params: toWire(mixedParams({ pools: [poolRule(POOL_A, 0), poolRule(POOL_B, 0), poolRule(contract(22), 0)] })), error: "ASSET_PARAMS_INVALID" },
  { name: "pool-exposure-zero", params: toWire(mixedParams({ pools: [poolRule(POOL_A, 0, { maxExposureBps: 0 })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "pool-exposure-over-10000", params: toWire(mixedParams({ pools: [poolRule(POOL_A, 0, { maxExposureBps: 10_001 })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "pool-asset-disallowed-by-mode", params: toWire(xlmParams({ pools: [poolRule(POOL_A, 0)] })), error: "ASSET_PARAMS_INVALID" },
  { name: "pool-is-a-token", params: toWire(baseParams({ pools: [poolRule(USDC, 0)] })), error: "ASSET_PARAMS_INVALID" },
  { name: "members-unsorted", params: toWire({ ...baseParams(), members: [...MEMBERS].reverse() }), error: "ASSET_PARAMS_INVALID" },
  { name: "members-duplicate", params: toWire({ ...baseParams(), members: [MEMBERS[0], MEMBERS[0]] }), error: "ASSET_PARAMS_INVALID" },
  { name: "members-empty", params: toWire({ ...baseParams(), members: [] }), error: "ASSET_PARAMS_INVALID" },
  { name: "members-too-many", params: toWire({ ...baseParams(), members: Array.from({ length: 17 }, (_, i) => account(10 + i)) }), error: "ASSET_PARAMS_INVALID" },
  { name: "agent-is-member", params: toWire({ ...baseParams(), agent: MEMBERS[0] }), error: "ASSET_PARAMS_INVALID" },
  { name: "agent-is-contract", params: toWire({ ...baseParams(), agent: contract(50) }), error: "ASSET_PARAMS_INVALID" },
  { name: "period-too-short", params: toWire({ ...baseParams(), periodSecs: 86_399n }), error: "ASSET_PARAMS_INVALID" },
  { name: "payee-is-token", params: toWire({ ...baseParams(), expensePayee: [USDC] }), error: "ASSET_PARAMS_INVALID" },
  { name: "two-payees", params: toWire({ ...baseParams(), expensePayee: [PAYEE, contract(31)] }), error: "ASSET_PARAMS_INVALID" },
  { name: "payee-is-pool", params: toWire({ ...baseParams(), expensePayee: [POOL_A] }), error: "ASSET_PARAMS_INVALID" },
  { name: "usdc-equals-xlm", params: toWire({ ...baseParams(), xlm: USDC }), error: "ASSET_PARAMS_INVALID" },
  { name: "schema-not-one", params: toWire({ ...baseParams(), schema: 2 }), error: "ASSET_PARAMS_INVALID" },
  { name: "version-zero", params: toWire({ ...baseParams(), version: 0 }), error: "ASSET_PARAMS_INVALID" },
  { name: "negative-amount", params: toWire({ ...baseParams(), assets: [{ ...LIMIT, maxAction: -1n }, ZERO_TERMS] }), error: "ASSET_PARAMS_INVALID" },
  { name: "min-liquid-over-10000", params: toWire({ ...baseParams(), assets: [{ ...LIMIT, minLiquidBps: 10_001 }, ZERO_TERMS] }), error: "ASSET_PARAMS_INVALID" },
  { name: "price-reflector-age-over-600", params: toWire(mixedParams({ price: [priceInput({ reflectorMaxAge: 601n })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-xlm-age-over-14400", params: toWire(mixedParams({ price: [priceInput({ xlmMaxAge: 14_401n })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-usdc-age-over-90000", params: toWire(mixedParams({ price: [priceInput({ usdcMaxAge: 90_001n })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-divergence-over-200", params: toWire(mixedParams({ price: [priceInput({ maxDivergenceBps: 201 })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-haircut-below-200", params: toWire(mixedParams({ price: [priceInput({ haircutBps: 199 })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-haircut-over-2000", params: toWire(mixedParams({ price: [priceInput({ haircutBps: 2_001 })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-min-rate-zero", params: toWire(mixedParams({ price: [priceInput({ minRate: 0n })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-rate-not-ordered", params: toWire(mixedParams({ price: [priceInput({ minRate: 100n, maxRate: 100n })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-op-bps-over-member", params: toWire(mixedParams({ price: [priceInput({ op: cap(301, 500n * 10_000_000n) })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-member-bps-over-period", params: toWire(mixedParams({ price: [priceInput({ member: cap(501, 750n * 10_000_000n) })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-period-bps-over-1000", params: toWire(mixedParams({ price: [priceInput({ period: cap(1_001, 1_000n * 10_000_000n), lifeBps: 1_500 })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-life-below-period", params: toWire(mixedParams({ price: [priceInput({ lifeBps: 499 })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-life-over-2000", params: toWire(mixedParams({ price: [priceInput({ lifeBps: 2_001 })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-amounts-out-of-order", params: toWire(mixedParams({ price: [priceInput({ op: cap(200, 800n * 10_000_000n) })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-weight-inverted", params: toWire(mixedParams({ price: [priceInput({ xlmMinBps: 9_001, xlmMaxBps: 9_000 })] })), error: "ASSET_PARAMS_INVALID" },
  { name: "price-weight-over-10000", params: toWire(mixedParams({ price: [priceInput({ xlmMaxBps: 10_001 })] })), error: "ASSET_PARAMS_INVALID" },
];

// Some raw encodings that a strict decoder must refuse. Built from a valid vector.
const base = baseParams();
const mixed = mixedParams();
type RawMap = { readonly map: readonly xdr.ScMapEntry[]; toXDR(format: "hex"): string };
const rawUsdc = assetParamsToScVal(base) as unknown as RawMap;
const rawMixed = assetParamsToScVal(mixed) as unknown as RawMap;
const sym = (entry: xdr.ScMapEntry): string => String((entry.key as unknown as { sym?: unknown }).sym);
const entryFor = (map: RawMap, key: string): xdr.ScMapEntry => {
  const entry = map.map.find((e) => sym(e) === key);
  if (!entry) throw new Error(`no entry ${key}`);
  return entry;
};
const replaceVal = (map: RawMap, key: string, val: xdr.ScVal): xdr.ScVal => xdr.ScVal.scvMap(map.map.map((e) => (
  sym(e) === key
    ? new xdr.ScMapEntry({ key: e.key, val })
    : new xdr.ScMapEntry({ key: e.key, val: e.val })
)));

function buildBadXdr(): { name: string; xdrHex: string; error: string }[] {
  const validHex = encodeAssetParams(base).xdrHex;
  const mixedHex = encodeAssetParams(mixed).xdrHex;
  expect(validHex).toBe(rawUsdc.toXDR("hex"));
  expect(mixedHex).toBe(rawMixed.toXDR("hex"));

  // Top-level struct keys out of order.
  const topEntries = rawUsdc.map;
  const topReordered = xdr.ScVal.scvMap([topEntries[1]!, topEntries[0]!, ...topEntries.slice(2)]);
  // Nested AssetTerms keys out of order (inside assets[0]).
  const assetsEntry = entryFor(rawUsdc, "assets");
  const assetsVec = (assetsEntry.val as unknown as { vec?: readonly xdr.ScVal[] }).vec ?? [];
  const firstAsset = assetsVec[0]! as unknown as RawMap;
  const firstMap = firstAsset.map;
  const assetReordered = xdr.ScVal.scvMap([firstMap[1]!, firstMap[0]!, ...firstMap.slice(2)]);
  const newAssetsVec = xdr.ScVal.scvVec([assetReordered, assetsVec[1]!]);
  const nestedReordered = replaceVal(rawUsdc, "assets", newAssetsVec);
  // Extra key at the top level.
  const extra = xdr.ScVal.scvMap([
    ...rawUsdc.map,
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("zzz"), val: xdr.ScVal.scvU32(0) }),
  ]);
  // Missing key at the top level.
  const missing = xdr.ScVal.scvMap(rawUsdc.map.slice(0, -1));
  // Duplicate key (replace the last symbol with an existing one).
  const duplicate = xdr.ScVal.scvMap(rawUsdc.map.map((e, i, all) => (i === all.length - 1
    ? new xdr.ScMapEntry({ key: all[0]!.key, val: e.val })
    : new xdr.ScMapEntry({ key: e.key, val: e.val }))));
  // Wrong type for schema (i128 instead of u32).
  const wrongType = replaceVal(rawUsdc, "schema", xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 1n })));
  // Structurally canonical but semantically invalid: USDC_ONLY with XLM asset terms set to 1.
  const xlmAssetMap = assetsVec[1]! as unknown as RawMap;
  const xlmTermsNonzero = xdr.ScVal.scvMap(xlmAssetMap.map.map((e) => (sym(e) === "max_action"
    ? new xdr.ScMapEntry({ key: e.key, val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 1n })) })
    : new xdr.ScMapEntry({ key: e.key, val: e.val }))));
  const semanticBad = replaceVal(rawUsdc, "assets", xdr.ScVal.scvVec([assetsVec[0]!, xlmTermsNonzero]));
  // Wrong vec length for assets (one instead of two).
  const oneAsset = replaceVal(rawUsdc, "assets", xdr.ScVal.scvVec([assetsVec[0]!]));

  return [
    { name: "top-map-keys-reordered", xdrHex: topReordered.toXDR("hex"), error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "nested-asset-keys-reordered", xdrHex: nestedReordered.toXDR("hex"), error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "top-extra-key", xdrHex: extra.toXDR("hex"), error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "top-missing-key", xdrHex: missing.toXDR("hex"), error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "top-duplicate-key", xdrHex: duplicate.toXDR("hex"), error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "schema-wrong-type", xdrHex: wrongType.toXDR("hex"), error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "assets-wrong-length", xdrHex: oneAsset.toXDR("hex"), error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "disallowed-asset-terms-nonzero", xdrHex: semanticBad.toXDR("hex"), error: "ASSET_PARAMS_INVALID" },
    { name: "trailing-byte", xdrHex: `${mixedHex}00`, error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "truncated", xdrHex: validHex.slice(0, -2), error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "uppercase-hex", xdrHex: validHex.toUpperCase(), error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "empty", xdrHex: "", error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "not-hex", xdrHex: "zz", error: "ASSET_PARAMS_NOT_CANONICAL" },
    { name: "wrong-top-type", xdrHex: xdr.ScVal.scvU32(1).toXDR("hex"), error: "ASSET_PARAMS_NOT_CANONICAL" },
  ];
}

const invalidDecode = buildBadXdr();

function fileText(): string {
  return `${JSON.stringify({
    about: "Shared encoding vectors for the asset-mandate terms (docs/ASSET_VAULT.md 7.1). Amounts are decimal strings. hash = sha256 of xdrHex. Synthetic data, not chain evidence. A strict decoder accepts only bytes that round-trip and whose object re-encodes identically.",
    valid,
    invalidEncode: invalidEncode.map(({ name, params, error }) => ({ name, params, error })),
    invalidDecode,
  }, null, 1)}\n`;
}

describe("asset-mandate shared encoding vectors", () => {
  it("has a vector for every mode and priced-deposit default", () => {
    expect(valid.map((v) => v.name)).toContain("usdc-only-defaults");
    expect(valid.map((v) => v.name)).toContain("xlm-only");
    expect(valid.map((v) => v.name)).toContain("mixed-priced-off-default");
    expect(valid.map((v) => v.name)).toContain("mixed-priced-on-recommended-caps");
    expect((valid.find((v) => v.name === "mixed-priced-off-default")!.params as { price: { pricedDeposit: boolean }[] }).price[0]!.pricedDeposit).toBe(false);
  });

  it.each(valid)("$name re-encodes to the recorded XDR and hash", (vector) => {
    const params = JSON.parse(JSON.stringify(vector.params), reviver) as AssetMandateParams;
    expect(encodeAssetParams(params)).toEqual({ xdrHex: vector.xdrHex, hash: vector.hash });
  });

  it.each(valid)("$name decodes to the same object with the same hash", (vector) => {
    const params = JSON.parse(JSON.stringify(vector.params), reviver) as AssetMandateParams;
    const decoded = decodeAssetParams(vector.xdrHex);
    expect(decoded.params).toEqual(params);
    expect(decoded.xdrHex).toBe(vector.xdrHex);
    expect(decoded.hash).toBe(vector.hash);
    expect(encodeAssetParams(decoded.params)).toEqual({ xdrHex: vector.xdrHex, hash: vector.hash });
  });

  it.each(invalidEncode)("refuses to encode $name", (vector) => {
    const params = JSON.parse(JSON.stringify(vector.params), reviver) as AssetMandateParams;
    try {
      encodeAssetParams(params);
      throw new Error("expected refusal");
    } catch (error) {
      expect((error as { code?: string }).code).toBe(vector.error);
    }
  });

  it.each(invalidDecode)("refuses to decode $name", (vector) => {
    try {
      decodeAssetParams(vector.xdrHex);
      throw new Error("expected refusal");
    } catch (error) {
      expect((error as { code?: string }).code).toBe(vector.error);
    }
  });

  it("matches the checked-in vector file", () => {
    if (globalThis.process.env.UPDATE_VECTORS === "1") writeFileSync(FILE, fileText());
    expect(readFileSync(FILE, "utf8")).toBe(fileText());
  });
});

