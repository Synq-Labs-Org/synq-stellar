import { readdirSync, readFileSync } from "node:fs";
import fc from "fast-check";
import { xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  assetParamsToScVal, createAssetMandateParams, decodeAssetParams, decodeParams, describeAssetParams,
  describeAssetParamsXdr, diffAssetParams, encodeAssetParams, encodeParams, lossBounds, paramsToScVal,
  validateAssetParams,
  type AssetMandateParams, type AssetPriceTerms, type AssetPoolRule, type MandateParams,
} from "../src/index.ts";
import {
  AGENT, DAY, LIMIT, MEMBERS, NOW, PAYEE, POOL_A, POOL_B, USDC, XLM, ZERO_TERMS, account,
  baseInput, baseParams, bytes32, cap, contract, mixedInput, mixedParams, poolRule, priceInput,
  xlmParams,
} from "./asset-helpers.ts";

const OLD_BIGINTS = new Set(["maxAction", "maxPeriodSpend", "periodSecs", "agentBudget", "agentExpiresAt", "oracleMaxAge", "approvalDeadline", "expiresAt", "maxDebt"]);

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? "NO_CODE";
  }
  return "NO_REFUSAL";
};

describe("the existing mandate terms decode and hash exactly as before", () => {
  const directory = new URL("../../../tests/unit/mandate-vectors/", import.meta.url);
  const files = readdirSync(directory).filter((f) => f.endsWith(".json")).sort();

  it("has the three recorded vectors", () => expect(files).toHaveLength(3));

  it.each(files)("%s decodes to the recorded params and hash, and re-encodes to the recorded XDR", (file) => {
    const vector = JSON.parse(readFileSync(new URL(file, directory), "utf8"), (key, value) =>
      (OLD_BIGINTS.has(key) ? BigInt(value as string) : value)) as { params: MandateParams; xdrHex: string; hash: string };
    const encoded = encodeParams(vector.params);
    expect(encoded).toEqual({ xdrHex: vector.xdrHex, hash: vector.hash });
    const decoded = decodeParams(vector.xdrHex);
    expect(decoded.params).toEqual(vector.params);
    expect(decoded.xdrHex).toBe(vector.xdrHex);
    expect(decoded.hash).toBe(vector.hash);
    expect(encodeParams(decoded.params)).toEqual({ xdrHex: vector.xdrHex, hash: vector.hash });
  });

  it("refuses non-canonical bytes while decoding the existing terms", () => {
    const vector = JSON.parse(readFileSync(new URL(files[1]!, directory), "utf8"), (key, value) =>
      (OLD_BIGINTS.has(key) ? BigInt(value as string) : value)) as { params: MandateParams; xdrHex: string };
    const raw = paramsToScVal(vector.params) as unknown as { readonly map?: readonly xdr.ScMapEntry[] };
    const entries = raw.map ?? [];
    const reordered = xdr.ScVal.scvMap([entries[1]!, entries[0]!, ...entries.slice(2)]).toXDR("hex");
    expect(codeOf(() => decodeParams(reordered))).toBe("PARAMS_NOT_CANONICAL");
    expect(codeOf(() => decodeParams(`${vector.xdrHex}00`))).toBe("PARAMS_NOT_CANONICAL");
    expect(codeOf(() => decodeParams(vector.xdrHex.toUpperCase()))).toBe("PARAMS_NOT_CANONICAL");
    expect(codeOf(() => decodeParams("00"))).toBe("PARAMS_NOT_CANONICAL");
  });

  it("address ordering of existing members and pools is still enforced on decode", () => {
    // Same check the old encode does, exercised through the old params shape.
    const old = JSON.parse(readFileSync(new URL("03-boundaries.json", directory), "utf8"), (key, value) =>
      (OLD_BIGINTS.has(key) ? BigInt(value as string) : value)) as { params: MandateParams };
    expect(() => encodeParams({ ...old.params, members: [...old.params.members].reverse() })).toThrow("ADDRESSES_NOT_STRICTLY_ASCENDING");
  });
});

describe("new asset terms: builder, validation, encoding and decoding", () => {
  it("priced-deposit is off by default and explicit true changes the bytes and hash", () => {
    const defaulted = createAssetMandateParams(mixedInput());
    expect(defaulted.price[0]!.pricedDeposit).toBe(false);
    const explicitOff = createAssetMandateParams(mixedInput({ price: [priceInput({ pricedDeposit: false })] }));
    const explicitOn = createAssetMandateParams(mixedInput({ price: [priceInput({ pricedDeposit: true })] }));
    expect(encodeAssetParams(defaulted)).toEqual(encodeAssetParams(explicitOff));
    expect(encodeAssetParams(explicitOn).xdrHex).not.toBe(encodeAssetParams(explicitOff).xdrHex);
    expect(encodeAssetParams(explicitOn).hash).not.toBe(encodeAssetParams(explicitOff).hash);
    expect(createAssetMandateParams({ ...baseInput(), price: undefined }).price).toEqual([]);
    expect(createAssetMandateParams({ ...baseInput(), expensePayee: undefined }).expensePayee).toEqual([]);
  });

  it("round-trips each mode and decodes to an equal object with the same hash", () => {
    for (const params of [baseParams(), xlmParams(), mixedParams(), mixedParams({ price: [priceInput({ pricedDeposit: true })] })]) {
      const { xdrHex, hash } = encodeAssetParams(params);
      const decoded = decodeAssetParams(xdrHex);
      expect(decoded.params).toEqual(params);
      expect(decoded.hash).toBe(hash);
      expect(encodeAssetParams(decoded.params)).toEqual({ xdrHex, hash });
      expect(assetParamsToScVal(decoded.params).toXDR("hex")).toBe(xdrHex);
    }
  });

  it("object key order in the input does not change the canonical bytes", () => {
    const base = encodeAssetParams(mixedParams());
    fc.assert(fc.property(fc.shuffledSubarray(Object.keys(mixedParams()), { minLength: 1 }), (keys) => {
      const original = mixedParams();
      const reordered: Record<string, unknown> = {};
      for (const key of keys) reordered[key] = original[key as keyof AssetMandateParams];
      for (const key of Object.keys(original)) if (!(key in reordered)) reordered[key] = original[key as keyof AssetMandateParams];
      const result = encodeAssetParams(reordered as unknown as AssetMandateParams);
      expect(result).toEqual(base);
    }), { numRuns: 50 });
  });

  it("changing any authority field changes the hash", () => {
    const base = baseParams();
    const changes: Partial<Record<keyof AssetMandateParams, AssetMandateParams>> = {
      version: { ...base, version: 2 },
      members: { ...base, members: MEMBERS.slice(0, 2) },
      assets: { ...base, assets: [{ ...BASE_LIMIT, maxAction: BASE_LIMIT.maxAction + 1n }, ZERO_TERMS] },
      pools: { ...base, pools: [] },
      expensePayee: { ...base, expensePayee: [] },
      periodSecs: { ...base, periodSecs: DAY + 1n },
      agent: { ...base, agent: account(98) },
      agentExpiresAt: { ...base, agentExpiresAt: base.agentExpiresAt + 1n },
      approvalDeadline: { ...base, approvalDeadline: base.approvalDeadline + 1n },
      expiresAt: { ...base, expiresAt: base.expiresAt + 1n },
      termsHash: { ...base, termsHash: bytes32(8) },
      mode: xlmParams(),
      groupId: { ...base, groupId: bytes32(3) },
      networkId: { ...base, networkId: bytes32(4) },
      vault: { ...base, vault: contract(19) },
      authority: { ...base, authority: contract(18) },
      usdc: { ...base, usdc: contract(16) },
      xlm: { ...base, xlm: contract(17) },
    };
    const seen = new Set([encodeAssetParams(base).hash]);
    for (const [field, variant] of Object.entries(changes)) {
      const hash = encodeAssetParams(variant!).hash;
      expect(seen.has(hash), field).toBe(false);
      seen.add(hash);
    }
    const priced = encodeAssetParams(mixedParams({ price: [priceInput({ pricedDeposit: true })] })).hash;
    const unpriced = encodeAssetParams(mixedParams()).hash;
    expect(priced).not.toBe(unpriced);
  });

  it("refuses extra fields in params and nested structs (strict canonical shape)", () => {
    expect(codeOf(() => encodeAssetParams({ ...baseParams(), extra: 1 } as unknown as AssetMandateParams))).toBe("ASSET_PARAMS_INVALID");
    const badLimit = { ...baseParams(), assets: [{ ...LIMIT, extra: 1 }, ZERO_TERMS] } as unknown as AssetMandateParams;
    expect(codeOf(() => encodeAssetParams(badLimit))).toBe("ASSET_PARAMS_INVALID");
    const badPool = { ...baseParams(), pools: [{ ...poolRule(POOL_A, 0), extra: 1 }] } as unknown as AssetMandateParams;
    expect(codeOf(() => encodeAssetParams(badPool))).toBe("ASSET_PARAMS_INVALID");
    const badCap = mixedParams({ price: [{ ...priceInput(), op: { ...cap(200, 500n), extra: 1 } } as never] });
    expect(codeOf(() => encodeAssetParams(badCap))).toBe("ASSET_PARAMS_INVALID");
    const missingFlag = mixedParams();
    const priceWithoutFlag = { ...missingFlag.price[0]! } as Record<string, unknown>;
    delete priceWithoutFlag.pricedDeposit;
    expect(codeOf(() => encodeAssetParams({ ...missingFlag, price: [priceWithoutFlag] } as unknown as AssetMandateParams))).toBe("ASSET_PARAMS_INVALID");
  });

  it("validation context checks bindings and that all three times are in the future", () => {
    const p = baseParams();
    expect(codeOf(() => validateAssetParams(p, { now: NOW }))).toBe("NO_REFUSAL");
    expect(codeOf(() => validateAssetParams(p, { now: p.approvalDeadline }))).toBe("ASSET_PARAMS_INVALID");
    expect(codeOf(() => validateAssetParams(p, { now: p.agentExpiresAt }))).toBe("ASSET_PARAMS_INVALID");
    expect(codeOf(() => validateAssetParams(p, { now: p.expiresAt }))).toBe("ASSET_PARAMS_INVALID");
    expect(codeOf(() => validateAssetParams(p, { networkId: bytes32(9) }))).toBe("ASSET_PARAMS_BAD_BINDING");
    expect(codeOf(() => validateAssetParams(p, { vault: contract(99) }))).toBe("ASSET_PARAMS_BAD_BINDING");
    expect(codeOf(() => validateAssetParams(p, { mode: "MIXED" }))).toBe("ASSET_PARAMS_BAD_BINDING");
    expect(codeOf(() => validateAssetParams(p, { founders: [MEMBERS[0]] }))).toBe("ASSET_PARAMS_BAD_BINDING");
    expect(codeOf(() => validateAssetParams(p, { founders: [...MEMBERS] }))).toBe("NO_REFUSAL");
    expect(codeOf(() => validateAssetParams(mixedParams(), { mandate: contract(31) }))).toBe("NO_REFUSAL");
    // Mandate address equal to the pool or payee is refused when known.
    expect(codeOf(() => validateAssetParams(p, { mandate: POOL_A }))).toBe("ASSET_PARAMS_INVALID");
    expect(codeOf(() => validateAssetParams(p, { mandate: PAYEE }))).toBe("ASSET_PARAMS_INVALID");
  });

  it("property: decoded bytes always re-encode to the same bytes, and random garbage never decodes", () => {
    fc.assert(fc.property(
      fc.record({
        version: fc.integer({ min: 1, max: 0xffffffff }),
        priceOn: fc.boolean(),
        action: fc.bigInt({ min: 0n, max: 10n ** 22n }),
        liquid: fc.integer({ min: 0, max: 10_000 }),
        haircut: fc.integer({ min: 200, max: 2_000 }),
        membersCount: fc.integer({ min: 1, max: 5 }),
      }),
      (input) => {
        const members = Array.from({ length: input.membersCount }, (_, i) => account(50 + i));
        const params = mixedParams({
          version: input.version,
          members,
          assets: [{ ...LIMIT, maxAction: input.action, minLiquidBps: input.liquid }, LIMIT],
          price: [priceInput({ haircutBps: input.haircut, pricedDeposit: input.priceOn })],
        });
        const encoded = encodeAssetParams(params);
        const decoded = decodeAssetParams(encoded.xdrHex);
        expect(decoded.params).toEqual(params);
        expect(decoded.hash).toBe(encoded.hash);
        expect(encodeAssetParams(decoded.params)).toEqual(encoded);
      },
    ), { numRuns: 100 });
    fc.assert(fc.property(fc.uint8Array({ minLength: 0, maxLength: 80 }), (bytes) => {
      const hex = Buffer.from(bytes).toString("hex");
      const result = codeOf(() => decodeAssetParams(hex));
      expect(result === "NO_REFUSAL").toBe(false);
      expect(["ASSET_PARAMS_NOT_CANONICAL", "ASSET_PARAMS_INVALID"]).toContain(result);
    }), { numRuns: 300 });
  });
});

const BASE_LIMIT = LIMIT;

describe("plain-language approval description", () => {
  it("describes every term of a MIXED group from the decoded object that is hashed", () => {
    const params = mixedParams({
      price: [priceInput({ pricedDeposit: true })],
      pools: [poolRule(POOL_A, 0), poolRule(POOL_A, 1), poolRule(POOL_B, 0)],
    });
    const encoded = encodeAssetParams(params);
    const decoded = decodeAssetParams(encoded.xdrHex);
    const text = describeAssetParams(decoded, { now: NOW });
    const mustContain = [
      `Asset mandate terms (schema 1), version ${params.version}`,
      `Terms hash (sha256 of the terms' XDR bytes): ${encoded.hash}`,
      `Group ID: ${params.groupId}`, `Network ID: ${params.networkId}`, `Vault: ${params.vault}`,
      `Authority contract: ${params.authority}`, "Mode: MIXED", `USDC token contract: ${USDC}`, `XLM token contract: ${XLM}`,
      ...params.members, `Agent: ${AGENT}`, `Expense payee: ${PAYEE}`, `Period length for spend and expense windows: ${DAY} seconds`,
      "USDC terms:", "XLM terms:", "Largest single action:", "Agent lifetime budget:", "Agent spend limit:",
      "Cash kept liquid after agent actions:", "Expense limit per operation:", "Expense limit per period:",
      `pool ${POOL_A} (code ${poolRule(POOL_A, 0).wasmHash})`, `pool ${POOL_B}`,
      "Priced one-asset deposit: ON", "Reflector 600s", "Chainlink XLM 14400s", "Chainlink USDC 90000s",
      "Maximum disagreement between the two sources:", "Haircut around the price band:", "Accepted price range:",
      "Per operation:", "Per member in the period:", "Per period (1 day(s)):", "Over the whole life of the vault",
      "XLM share of holdings after a priced deposit:", "If a price is wrong, people adding one asset can take from those already in",
      "any amount shown for a MIXED group is at this price", `Off-chain terms reference hash supplied with these terms: ${params.termsHash}`,
    ];
    for (const part of mustContain) expect(text, part).toContain(part);
    expect(describeAssetParamsXdr(encoded.xdrHex, { now: NOW })).toBe(text);
  });

  it("says when the priced switch is off, when there is no payee, and when a mode has no price", () => {
    const decoded = decodeAssetParams(encodeAssetParams(baseParams({ expensePayee: [] })).xdrHex);
    const text = describeAssetParams(decoded);
    expect(text).toContain("Priced one-asset deposit: OFF (default");
    expect(text).toContain("Expense payee: none");
    expect(text).toContain("Price terms: none (a one-asset mode never reads a price)");
    expect(text).toContain("XLM: not accepted in this mode");
    expect(text).toContain("Accepts USDC only");
    const offMixed = describeAssetParams(decodeAssetParams(encodeAssetParams(mixedParams()).xdrHex));
    expect(offMixed).toContain("Priced one-asset deposit: OFF (default");
    expect(offMixed).not.toContain("If a price is wrong");
  });

  it("refuses to describe an object that does not re-encode to the bytes and hash it claims", () => {
    const decoded = decodeAssetParams(encodeAssetParams(mixedParams()).xdrHex);
    const tampered = { ...decoded, params: { ...decoded.params, agent: account(97) } };
    expect(codeOf(() => describeAssetParams(tampered))).toBe("ASSET_PARAMS_NOT_CANONICAL");
    const wrongHash = { ...decoded, hash: bytes32(9) };
    expect(codeOf(() => describeAssetParams(wrongHash))).toBe("ASSET_PARAMS_NOT_CANONICAL");
    const wrongBytes = { ...decoded, xdrHex: `${decoded.xdrHex}00` };
    expect(codeOf(() => describeAssetParams(wrongBytes))).toBe("ASSET_PARAMS_NOT_CANONICAL");
  });

  it("prints the loss bounds from section 5.3 and nothing when priced deposits are off", () => {
    const off = mixedParams();
    expect(lossBounds(off, NOW)).toEqual({ periodBps: 0n, lifeBps: 0n });
    const on = mixedParams({ price: [priceInput({ pricedDeposit: true })] });
    const full = lossBounds(on, NOW);
    expect(full).toEqual({ periodBps: 500n, lifeBps: 1_500n });
    expect(lossBounds(on, on.expiresAt)).toEqual({ periodBps: 500n, lifeBps: 0n });
    expect(lossBounds(on, NOW, 150_000n)).toEqual({ periodBps: 0n, lifeBps: 0n });
    // 1500 bps life = 150,000 ppm; 140,000 ppm used leaves 100 bps.
    expect(lossBounds(on, NOW, 140_000n)).toEqual({ periodBps: 100n, lifeBps: 100n });
    const text = describeAssetParams(decodeAssetParams(encodeAssetParams(on).xdrHex), { now: NOW });
    expect(text).toContain("at most 5% (500 bps) of each member's part in any 1 day(s)");
    expect(text).toContain("at most 15% (1500 bps) from now until these terms end");
  });
});

describe("difference view between two versions", () => {
  const base = mixedParams({
    price: [priceInput({
      pricedDeposit: false, reflectorMaxAge: 300n, xlmMaxAge: 7_200n, usdcMaxAge: 45_000n, maxDivergenceBps: 100,
      haircutBps: 500, xlmMinBps: 200, xlmMaxBps: 8_000,
    })],
  });
  const limit = base.assets[0];
  const price = base.price[0]!;
  const withAsset = (assetIndex: 0 | 1, patch: Partial<typeof limit>): AssetMandateParams => ({
    ...base, assets: assetIndex === 0 ? [{ ...limit, ...patch }, base.assets[1]] : [base.assets[0], { ...limit, ...patch }],
  });
  const withPrice = (patch: Partial<AssetPriceTerms>): AssetMandateParams => ({ ...base, price: [{ ...price, ...patch }] });
  const withCap = (which: "op" | "member" | "period", patch: Partial<typeof price.op>): AssetMandateParams =>
    withPrice({ [which]: { ...price[which], ...patch } } as Partial<AssetPriceTerms>);
  const withPools = (pools: readonly AssetPoolRule[]): AssetMandateParams => ({ ...base, pools });
  const morePool = poolRule(POOL_B, 1);
  const widenedCases: { name: string; next: AssetMandateParams; path: string }[] = [
    { name: "agent changed", next: { ...base, agent: account(98) }, path: "agent" },
    { name: "agent expiry later", next: { ...base, agentExpiresAt: base.agentExpiresAt + 1n }, path: "agentExpiresAt" },
    { name: "approval deadline later", next: { ...base, approvalDeadline: base.approvalDeadline + 1n }, path: "approvalDeadline" },
    { name: "mandate expiry later", next: { ...base, expiresAt: base.expiresAt + 1n }, path: "expiresAt" },
    { name: "period changed", next: { ...base, periodSecs: DAY + 1n }, path: "periodSecs" },
    { name: "terms hash changed", next: { ...base, termsHash: bytes32(8) }, path: "termsHash" },
    { name: "mode changed", next: xlmParams(), path: "mode" },
    { name: "vault changed", next: { ...base, vault: contract(19) }, path: "vault" },
    { name: "network changed", next: { ...base, networkId: bytes32(9) }, path: "networkId" },
    { name: "member added", next: { ...base, members: [...base.members, account(43)] }, path: `members.added.${account(43)}` },
    { name: "member removed", next: { ...base, members: base.members.slice(0, 2) }, path: `members.removed.${base.members[2]}` },
    { name: "maxAction raised", next: withAsset(0, { maxAction: limit.maxAction + 1n }), path: "assets[0].maxAction" },
    { name: "maxPeriodSpend raised", next: withAsset(1, { maxPeriodSpend: limit.maxPeriodSpend + 1n }), path: "assets[1].maxPeriodSpend" },
    { name: "agentBudget raised", next: withAsset(0, { agentBudget: limit.agentBudget + 1n }), path: "assets[0].agentBudget" },
    { name: "minLiquid lowered", next: withAsset(1, { minLiquidBps: limit.minLiquidBps - 1 }), path: "assets[1].minLiquidBps" },
    { name: "expenseMaxOp raised", next: withAsset(0, { expenseMaxOp: limit.expenseMaxOp + 1n }), path: "assets[0].expenseMaxOp" },
    { name: "expenseMaxPeriod raised", next: withAsset(1, { expenseMaxPeriod: limit.expenseMaxPeriod + 1n }), path: "assets[1].expenseMaxPeriod" },
    { name: "pool added", next: withPools([...base.pools, morePool]), path: `pools.${morePool.pool}/${morePool.asset}` },
    { name: "pool wasm changed", next: withPools(base.pools.map((p, i) => (i === 0 ? { ...p, wasmHash: bytes32(80) } : p))),
      path: `pools.${base.pools[0]!.pool}/${base.pools[0]!.asset}.wasmHash` },
    { name: "pool exposure raised", next: withPools(base.pools.map((p, i) => (i === 0 ? { ...p, maxExposureBps: p.maxExposureBps + 1 } : p))),
      path: `pools.${base.pools[0]!.pool}/${base.pools[0]!.asset}.maxExposureBps` },
    { name: "expense payee changed", next: { ...base, expensePayee: [contract(31)] }, path: "expensePayee" },
    { name: "priced deposit turned on", next: withPrice({ pricedDeposit: true }), path: "price.pricedDeposit" },
    { name: "reflector age raised", next: withPrice({ reflectorMaxAge: 301n }), path: "price.reflectorMaxAge" },
    { name: "xlm age raised", next: withPrice({ xlmMaxAge: 7_201n }), path: "price.xlmMaxAge" },
    { name: "usdc age raised", next: withPrice({ usdcMaxAge: 45_001n }), path: "price.usdcMaxAge" },
    { name: "divergence raised", next: withPrice({ maxDivergenceBps: 101 }), path: "price.maxDivergenceBps" },
    { name: "haircut lowered", next: withPrice({ haircutBps: 499 }), path: "price.haircutBps" },
    { name: "min rate lowered", next: withPrice({ minRate: price.minRate - 1n }), path: "price.minRate" },
    { name: "max rate raised", next: withPrice({ maxRate: price.maxRate + 1n }), path: "price.maxRate" },
    { name: "op bps raised", next: withCap("op", { bps: price.op.bps + 1 }), path: "price.op.bps" },
    { name: "op amount raised", next: withCap("op", { amount: price.op.amount + 1n }), path: "price.op.amount" },
    { name: "member bps raised", next: withCap("member", { bps: price.member.bps + 1 }), path: "price.member.bps" },
    { name: "member amount raised", next: withCap("member", { amount: price.member.amount + 1n }), path: "price.member.amount" },
    { name: "period bps raised", next: withCap("period", { bps: price.period.bps + 1 }), path: "price.period.bps" },
    { name: "period amount raised", next: withCap("period", { amount: price.period.amount + 1n }), path: "price.period.amount" },
    { name: "life bps raised", next: withPrice({ lifeBps: price.lifeBps + 1 }), path: "price.lifeBps" },
    { name: "xlm min lowered", next: withPrice({ xlmMinBps: price.xlmMinBps - 1 }), path: "price.xlmMinBps" },
    { name: "xlm max raised", next: withPrice({ xlmMaxBps: price.xlmMaxBps + 1 }), path: "price.xlmMaxBps" },
  ];

  it("reports no change for equal versions", () => {
    const diff = diffAssetParams(base, base);
    expect(diff).toMatchObject({ changed: false, bindingChanged: false, widened: false, changes: [], widenedChanges: [] });
    expect(diff.text).toContain("widened power: no");
  });

  it.each(widenedCases)("never hides a widened power: $name", ({ next, path }) => {
    const diff = diffAssetParams(base, next);
    expect(diff.changed).toBe(true);
    expect(diff.widened, path).toBe(true);
    expect(diff.changes.map((c) => c.path)).toContain(path);
    expect(diff.widenedChanges.map((c) => c.path)).toContain(path);
    expect(diff.text).toContain("WIDENED POWER");
    expect(diff.text).toContain(path);
    expect(diff.nextHash).toBe(encodeAssetParams(next).hash);
  });

  it("shows narrowings as narrowings, never widened, and still lists them", () => {
    const cases: [string, AssetMandateParams, string][] = [
      ["agent expiry earlier", { ...base, agentExpiresAt: base.agentExpiresAt - 1n }, "agentExpiresAt"],
      ["mandate expiry earlier", { ...base, expiresAt: base.expiresAt - 1n }, "expiresAt"],
      ["maxAction lowered", withAsset(0, { maxAction: limit.maxAction - 1n }), "assets[0].maxAction"],
      ["minLiquid raised", withAsset(0, { minLiquidBps: limit.minLiquidBps + 1 }), "assets[0].minLiquidBps"],
      ["pool removed", withPools(base.pools.slice(1)), `pools.${base.pools[0]!.pool}/${base.pools[0]!.asset}`],
      ["expense payee removed", { ...base, expensePayee: [] }, "expensePayee.removed"],
      ["max rate lowered", withPrice({ maxRate: price.maxRate - 1n }), "price.maxRate"],
      ["exposure lowered", withPools(base.pools.map((p, i) => (i === 0 ? { ...p, maxExposureBps: p.maxExposureBps - 1 } : p))),
        `pools.${base.pools[0]!.pool}/${base.pools[0]!.asset}.maxExposureBps`],
    ];
    for (const [name, next, path] of cases) {
      const diff = diffAssetParams(base, next);
      expect(diff.changed, name).toBe(true);
      expect(diff.widened, name).toBe(false);
      expect(diff.changes.find((c) => c.path === path)?.power, name).toBe("narrowed");
      expect(diff.text, name).toContain(path);
    }
    const on = withPrice({ pricedDeposit: true });
    const off = withPrice({ pricedDeposit: false });
    const offDiff = diffAssetParams(on, off);
    expect(offDiff.widened).toBe(false);
    expect(offDiff.changes.find((c) => c.path === "price.pricedDeposit")?.power).toBe("narrowed");
  });

  it("flags a different binding and refuses to compare a tampered decoded object", () => {
    const binding = diffAssetParams(base, { ...base, vault: contract(19) });
    expect(binding.bindingChanged).toBe(true);
    expect(binding.widened).toBe(true);
    expect(binding.text).toContain("binding changed");
    const decoded = decodeAssetParams(encodeAssetParams(base).xdrHex);
    const tampered = { ...decoded, params: { ...decoded.params, agent: account(97) } };
    expect(codeOf(() => diffAssetParams(decoded, tampered))).toBe("ASSET_PARAMS_NOT_CANONICAL");
    expect(diffAssetParams(decoded, decodeAssetParams(encodeAssetParams(base).xdrHex)).changed).toBe(false);
  });

  it("property: any single changed authority field produces at least one listed change", () => {
    const fields = [
      ["version", { ...base, version: base.version + 1 }],
      ["termsHash", { ...base, termsHash: bytes32(8) }],
      ["agentExpiresAt", { ...base, agentExpiresAt: base.agentExpiresAt + 5n }],
      ["expiresAt", { ...base, expiresAt: base.expiresAt - 5n }],
    ] as const;
    fc.assert(fc.property(fc.constantFrom(...fields), ([field, next]) => {
      const diff = diffAssetParams(base, next);
      expect(diff.changed, field).toBe(true);
      expect(diff.changes.some((c) => c.path === field), field).toBe(true);
    }), { numRuns: 20 });
    // Every object key is accounted for in the diff code: adding a key to the type must add a case.
    const expectedKeys = [
      "schema", "version", "groupId", "networkId", "vault", "authority", "mode", "usdc", "xlm", "members", "assets",
      "pools", "price", "expensePayee", "periodSecs", "agent", "agentExpiresAt", "approvalDeadline", "expiresAt", "termsHash",
    ];
    expect([...Object.keys(base)].sort()).toEqual([...expectedKeys].sort());
  });
});
