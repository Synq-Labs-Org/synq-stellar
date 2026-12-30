// LOCAL_UNIT: pure integer property and attack tests. No network, no floats, no signing.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { I128_MAX } from "@sync-stellar/domain";
import type { PoolQuote } from "@sync-stellar/plugin-aquarius";
import {
  AQUARIUS_POOL, CONCENTRATED_RELEASE_HASH, FEE_BPS, TICK_SPACING, TOKEN0, TOKEN1, XLM,
} from "@sync-stellar/plugin-aquarius/pins";
import {
  BPS, DEFAULT_FLAGS, DEFAULT_TERM_TTL_SECONDS, MAX_POOL_INPUT_SHARE_BPS, MAX_POOL_OUTPUT_SHARE_BPS,
  MAX_PRICE_DEVIATION_BPS, MAX_SLIPPAGE_BPS, MAX_TERM_TTL_SECONDS, MIN_POOL_RESERVE_ATOMS,
  assertSwapRoute, buildSwapTerms, checkRateDivergence, finishedSwapMatches, serializeSwapTerms,
  reduceRate, resolveOracleRate, swapRoute, swapTermsWire, verifyFinishedSwap,
  type Direction, type FinishedSwap, type PriceSet, type SwapPrices, type SwapTerms,
} from "../src/index.ts";

const U = 10_000_000n;
const NOW = 1_800_000_000n;
const XLM_14 = 11_600_000_000_000n; // 0.116
const USDC_14 = 100_000_000_000_000n; // 1.0
const XLM_18 = 116_000_000_000_000_000n;
const USDC_18 = 1_000_000_000_000_000_000n;

function priceSet(xlm: bigint, usdc: bigint, decimals: number, overrides: Partial<PriceSet> = {}): PriceSet {
  return {
    xlmUsd: { atoms: xlm, decimals, feedTime: NOW - 100n },
    usdcUsd: { atoms: usdc, decimals, feedTime: NOW - 100n },
    observedTime: NOW,
    ledgerTime: NOW - 1n,
    ...overrides,
  };
}

function prices(overrides: {
  reflector?: Partial<PriceSet>; chainlink?: Partial<PriceSet>;
  reflectorXlm?: bigint; reflectorUsdc?: bigint; chainlinkXlm?: bigint; chainlinkUsdc?: bigint;
} = {}): SwapPrices {
  return {
    reflector: priceSet(overrides.reflectorXlm ?? XLM_14, overrides.reflectorUsdc ?? USDC_14, 14, {
      xlmUsd: { atoms: overrides.reflectorXlm ?? XLM_14, decimals: 14, feedTime: NOW - 100n },
      usdcUsd: { atoms: overrides.reflectorUsdc ?? USDC_14, decimals: 14, feedTime: NOW - 100n },
      ...overrides.reflector,
    }),
    chainlink: priceSet(overrides.chainlinkXlm ?? XLM_18, overrides.chainlinkUsdc ?? USDC_18, 18, {
      xlmUsd: { atoms: overrides.chainlinkXlm ?? XLM_18, decimals: 18, feedTime: NOW - 3_600n },
      usdcUsd: { atoms: overrides.chainlinkUsdc ?? USDC_18, decimals: 18, feedTime: NOW - 7_200n },
      ...overrides.chainlink,
    }),
  };
}

function quoteFor(direction: Direction, amountIn: bigint, overrides: Partial<PoolQuote> = {}): PoolQuote {
  const reserve0 = 440_000n * U;
  const reserve1 = 4_200_000n * U;
  const num = direction === "XLM_TO_USDC" ? XLM_14 : USDC_14;
  const den = direction === "XLM_TO_USDC" ? USDC_14 : XLM_14;
  const amountOut = (amountIn * num * 9_970n) / (den * BPS);
  const xlmToUsdc = direction === "XLM_TO_USDC";
  return {
    direction,
    pool: AQUARIUS_POOL,
    codeHash: CONCENTRATED_RELEASE_HASH,
    token0: TOKEN0,
    token1: TOKEN1,
    decimals0: 7,
    decimals1: 7,
    tokenIn: xlmToUsdc ? TOKEN1 : TOKEN0,
    tokenOut: xlmToUsdc ? TOKEN0 : TOKEN1,
    inIndex: xlmToUsdc ? 1 : 0,
    outIndex: xlmToUsdc ? 0 : 1,
    amountIn,
    amountOut,
    reserve0,
    reserve1,
    reserveIn: xlmToUsdc ? reserve1 : reserve0,
    reserveOut: xlmToUsdc ? reserve0 : reserve1,
    activeLiquidity: 5_438_982_234_764n,
    feeBps: FEE_BPS,
    tickSpacing: TICK_SPACING,
    sqrtPriceX96: 234_029_298_846_055_945_261_309_846_298n,
    tick: 21_663,
    ledger: 6_405_715,
    closeTime: NOW - 10n,
    observedTime: NOW - 10n,
    quoteDigest: "a".repeat(64),
    ...overrides,
  };
}

const quote = quoteFor("XLM_TO_USDC", 1_000n * U);
const baseTerms = () => buildSwapTerms({ quote, prices: prices(), slippageBps: 50, now: NOW });

function finished(terms: SwapTerms, overrides: Partial<FinishedSwap> = {}): FinishedSwap {
  return {
    pool: terms.pool,
    codeHash: terms.codeHash,
    direction: terms.direction,
    tokenIn: terms.tokenIn,
    tokenOut: terms.tokenOut,
    inIndex: terms.inIndex,
    outIndex: terms.outIndex,
    inputAmount: terms.exactInput,
    outputAmount: terms.quotedOutput,
    ledger: terms.quotedLedger + 1,
    closeTime: terms.expiry,
    ...overrides,
  };
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

describe("swap terms", () => {
  it("builds exact two-sided terms for XLM to USDC and USDC to XLM", () => {
    for (const direction of ["XLM_TO_USDC", "USDC_TO_XLM"] as const) {
      const q = quoteFor(direction, direction === "XLM_TO_USDC" ? 1_000n * U : 100n * U);
      const terms = buildSwapTerms({ quote: q, prices: prices(), slippageBps: 50, now: NOW });
      expect(terms).toMatchObject({
        version: 1, kind: "SWAP", visible: true, pool: AQUARIUS_POOL, codeHash: CONCENTRATED_RELEASE_HASH,
        direction, tokenIn: direction === "XLM_TO_USDC" ? XLM : TOKEN0,
        tokenOut: direction === "XLM_TO_USDC" ? TOKEN0 : XLM,
        inIndex: direction === "XLM_TO_USDC" ? 1 : 0, outIndex: direction === "XLM_TO_USDC" ? 0 : 1,
        exactInput: q.amountIn, quotedOutput: q.amountOut, slippageBps: 50,
        createdAt: NOW, expiry: NOW + DEFAULT_TERM_TTL_SECONDS,
        maxFeedDivergenceBps: 200, maxPriceDeviationBps: 200,
      });
      expect(terms.minOutput).toBe(ceilDiv(q.amountOut * (BPS - 50n), BPS));
      expect(terms.minOutput).toBeGreaterThan(0n);
      expect(terms.maxOutput).toBeGreaterThanOrEqual(terms.minOutput);
      expect(terms.priceBounds.lower.num * terms.priceBounds.upper.den).toBeLessThan(terms.priceBounds.upper.num * terms.priceBounds.lower.den);
      const baseRate = direction === "XLM_TO_USDC" ? { num: 29n, den: 250n } : { num: 250n, den: 29n };
      expect(terms.reflectorRate).toEqual(baseRate);
      expect(terms.chainlinkRate).toEqual(baseRate);
      expect(finishedSwapMatches(terms, finished(terms))).toBe(true);
    }
  });

  it("rounds minimum output up and checks exact input and bounds on a finished swap", () => {
    const q = quoteFor("XLM_TO_USDC", 1_000_000n, { amountOut: 115_652n }); // 1 bps below 115,652.0? set explicit
    // 115652 * 9999 / 10000 = 115640.4348 -> ceil 115641
    const terms = buildSwapTerms({ quote: q, prices: prices(), slippageBps: 1, now: NOW });
    expect(terms.minOutput).toBe(115_641n);
    expect(terms.minOutput).toBeGreaterThan((q.amountOut * (BPS - 1n)) / BPS);
    verifyFinishedSwap(terms, finished(terms, { outputAmount: terms.minOutput }));
    verifyFinishedSwap(terms, finished(terms, { outputAmount: terms.maxOutput }));
    expect(() => verifyFinishedSwap(terms, finished(terms, { outputAmount: terms.minOutput - 1n }))).toThrow("SWAP_OUTPUT_BELOW_MIN");
    expect(() => verifyFinishedSwap(terms, finished(terms, { outputAmount: terms.maxOutput + 1n }))).toThrow("SWAP_OUTPUT_ABOVE_MAX");
    expect(() => verifyFinishedSwap(terms, finished(terms, { inputAmount: terms.exactInput + 1n }))).toThrow("SWAP_INPUT_MISMATCH");
    expect(() => verifyFinishedSwap(terms, finished(terms, { closeTime: terms.expiry + 1n }))).toThrow("SWAP_EXPIRED");
  });

  it("builds JSON-safe, canonical wire terms without floats or bigint values", () => {
    const terms = baseTerms();
    const wire = swapTermsWire(terms);
    expect(JSON.parse(serializeSwapTerms(terms))).toEqual(wire);
    expect(wire).toMatchObject({
      version: 1, kind: "SWAP", visible: true, exactInput: terms.exactInput.toString(),
      minOutput: terms.minOutput.toString(), maxOutput: terms.maxOutput.toString(),
      expiry: terms.expiry.toString(),
    });
    expect(JSON.stringify(wire)).not.toMatch(/[0-9]\.[0-9]/);
    expect(serializeSwapTerms(baseTerms())).toBe(serializeSwapTerms(terms));
  });
});

describe("two-sided oracle bounds", () => {
  it("keeps the finished price within 200 bps of both feeds, whichever is higher", () => {
    const close = NOW - 10n;
    const baseRef = reduceRate(XLM_14, USDC_14);
    const highXlm = (XLM_18 * 10_200n) / 10_000n;
    const lowUsdc = (USDC_18 * 10_200n) / 10_000n;
    const cases: Array<{ label: string; chain: SwapPrices; chainRate: { num: bigint; den: bigint } }> = [
      {
        label: "chainlink above reflector by 200 bps",
        chain: prices({ chainlinkXlm: highXlm }),
        chainRate: reduceRate(highXlm, USDC_18),
      },
      {
        label: "chainlink below reflector by 200 bps",
        chain: prices({ chainlinkUsdc: lowUsdc }),
        chainRate: reduceRate(XLM_18 * 10_000n, USDC_18 * 10_200n),
      },
    ];
    for (const { label, chain, chainRate } of cases) {
      for (const direction of ["XLM_TO_USDC", "USDC_TO_XLM"] as const) {
        const r = resolveOracleRate(chain, direction, NOW, close);
        const expectedRef = direction === "XLM_TO_USDC" ? baseRef : reduceRate(baseRef.den, baseRef.num);
        const expectedChain = direction === "XLM_TO_USDC" ? chainRate : reduceRate(chainRate.den, chainRate.num);
        expect(r.reflectorRate, `${label} ${direction}`).toEqual(expectedRef);
        expect(r.chainlinkRate, `${label} ${direction}`).toEqual(expectedChain);
        const refHigh = expectedRef.num * expectedChain.den >= expectedChain.num * expectedRef.den;
        const high = refHigh ? expectedRef : expectedChain;
        const low = refHigh ? expectedChain : expectedRef;
        expect(r.lower).toEqual(reduceRate(high.num * 9_800n, high.den * 10_000n));
        expect(r.upper).toEqual(reduceRate(low.num * 10_200n, low.den * 10_000n));
        expect(r.lower.num * r.upper.den <= r.upper.num * r.lower.den).toBe(true);
      }
    }
  });

  it("refuses an output that only the old lower-feed floor allowed", () => {
    const highXlm = (XLM_18 * 10_200n) / 10_000n;
    const lowUsdc = (USDC_18 * 10_200n) / 10_000n;
    const amountIn = 1_000n * U;
    // Rounds just above old lower-feed * 0.98 but below the higher feed * 0.98.
    for (const feed of [prices({ chainlinkXlm: highXlm }), prices({ chainlinkUsdc: lowUsdc })]) {
      const r = resolveOracleRate(feed, "XLM_TO_USDC", NOW, NOW - 10n);
      const reflectedLow = r.reflectorRate.num * r.chainlinkRate.den <= r.chainlinkRate.num * r.reflectorRate.den;
      const lowRate = reflectedLow ? r.reflectorRate : r.chainlinkRate;
      const oldLower = reduceRate(lowRate.num * 9_800n, lowRate.den * 10_000n);
      const oldMin = ceilDiv(amountIn * oldLower.num, oldLower.den);
      const newMin = ceilDiv(amountIn * r.lower.num, r.lower.den);
      expect(oldMin).toBeLessThan(newMin);
      const middle = oldMin + (newMin - oldMin) / 2n;
      const q = quoteFor("XLM_TO_USDC", amountIn, { amountOut: middle });
      expect(() => buildSwapTerms({ quote: q, prices: feed, slippageBps: 50, now: NOW })).toThrow("QUOTE_TOO_LOW");
    }
  });

  it("rounds each price edge by at most one atom against the pool's favour", () => {
    // Equal feeds: rate 29/250, lower 1421/12500, upper 1479/12500.
    const amountIn = 12_501n;
    const lowerFloor = (amountIn * 1_421n + 12_499n) / 12_500n; // 1422 (ceil)
    const upperFloor = (amountIn * 1_479n) / 12_500n; // 1479 (floor)
    expect(lowerFloor).toBe(1_422n);
    expect(upperFloor).toBe(1_479n);
    const lowerQuote = quoteFor("XLM_TO_USDC", amountIn, { amountOut: lowerFloor });
    const lowerTerms = buildSwapTerms({ quote: lowerQuote, prices: prices(), slippageBps: 0, now: NOW });
    expect(lowerTerms.minOutput).toBe(1_422n);
    expect(lowerTerms.maxOutput).toBe(1_479n);
    expect(() => buildSwapTerms({
      quote: quoteFor("XLM_TO_USDC", amountIn, { amountOut: lowerFloor - 1n }), prices: prices(), slippageBps: 0, now: NOW,
    })).toThrow("QUOTE_TOO_LOW");
    const upperQuote = quoteFor("XLM_TO_USDC", amountIn, { amountOut: upperFloor });
    const upperTerms = buildSwapTerms({ quote: upperQuote, prices: prices(), slippageBps: 0, now: NOW });
    expect(upperTerms.minOutput).toBe(1_479n);
    expect(upperTerms.maxOutput).toBe(1_479n);
    expect(() => buildSwapTerms({
      quote: quoteFor("XLM_TO_USDC", amountIn, { amountOut: upperFloor + 1n }), prices: prices(), slippageBps: 0, now: NOW,
    })).toThrow("QUOTE_TOO_HIGH");
    expect(finishedSwapMatches(lowerTerms, { ...finished(lowerTerms), outputAmount: 1_421n })).toBe(false);
    expect(finishedSwapMatches(upperTerms, { ...finished(upperTerms), outputAmount: 1_480n })).toBe(false);
    expect(finishedSwapMatches(lowerTerms, { ...finished(lowerTerms), outputAmount: 1_479n })).toBe(true);
  });
});

describe("swap property tests", () => {
  it("always produces ordered bounds that contain the quote and round the floor up", () => {
    fc.assert(fc.property(
      fc.bigInt({ min: 1_001n, max: 10_000n * U }),
      fc.integer({ min: 0, max: MAX_SLIPPAGE_BPS }),
      fc.constantFrom<Direction>("XLM_TO_USDC", "USDC_TO_XLM"),
      (amountIn, slippageBps, direction) => {
        const q = quoteFor(direction, amountIn);
        const terms = buildSwapTerms({ quote: q, prices: prices(), slippageBps, now: NOW });
        expect(typeof terms.minOutput).toBe("bigint");
        expect(typeof terms.maxOutput).toBe("bigint");
        expect(terms.exactInput).toBe(amountIn);
        expect(terms.minOutput).toBeGreaterThan(0n);
        expect(terms.minOutput).toBeLessThanOrEqual(terms.quotedOutput);
        expect(terms.maxOutput).toBeGreaterThanOrEqual(terms.quotedOutput);
        const slipFloor = ceilDiv(q.amountOut * (BPS - BigInt(slippageBps)), BPS);
        const lowerFloor = ceilDiv(amountIn * terms.priceBounds.lower.num, terms.priceBounds.lower.den);
        const upperCap = (amountIn * terms.priceBounds.upper.num) / terms.priceBounds.upper.den;
        expect(terms.minOutput).toBe(slipFloor > lowerFloor ? slipFloor : lowerFloor);
        expect(terms.maxOutput).toBe(upperCap);
        expect(terms.expiry).toBe(NOW + DEFAULT_TERM_TTL_SECONDS);
        expect(finishedSwapMatches(terms, finished(terms, { outputAmount: terms.minOutput }))).toBe(true);
        expect(finishedSwapMatches(terms, finished(terms, { outputAmount: terms.maxOutput }))).toBe(true);
        expect(finishedSwapMatches(terms, finished(terms, { outputAmount: terms.minOutput - 1n }))).toBe(false);
        expect(finishedSwapMatches(terms, finished(terms, { outputAmount: terms.maxOutput + 1n }))).toBe(false);
        expect(finishedSwapMatches(terms, finished(terms, { inputAmount: amountIn + 1n }))).toBe(false);
        expect(finishedSwapMatches(terms, finished(terms, { closeTime: terms.expiry + 1n }))).toBe(false);
      },
    ), { numRuns: 120 });
  });

  it("never lowers the minimum floor when slippage rises", () => {
    fc.assert(fc.property(
      fc.bigInt({ min: 1_001n, max: 10_000n * U }),
      fc.integer({ min: 0, max: MAX_SLIPPAGE_BPS }),
      fc.integer({ min: 0, max: MAX_SLIPPAGE_BPS }),
      (amountIn, a, b) => {
        const q = quoteFor("XLM_TO_USDC", amountIn);
        const low = buildSwapTerms({ quote: q, prices: prices(), slippageBps: Math.min(a, b), now: NOW });
        const high = buildSwapTerms({ quote: q, prices: prices(), slippageBps: Math.max(a, b), now: NOW });
        expect(high.minOutput).toBeLessThanOrEqual(low.minOutput);
        expect(high.minOutput).toBeGreaterThanOrEqual(ceilDiv(amountIn * high.priceBounds.lower.num, high.priceBounds.lower.den));
      },
    ), { numRuns: 100 });
  });

  it("refuses divergence boundaries exactly", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 400 }), (bps) => {
      const base = { num: 116n, den: 1000n };
      const other = { num: 116n * (10_000n + BigInt(bps)), den: 1000n * 10_000n };
      if (bps > 200) expect(() => checkRateDivergence(base, other, 200n)).toThrow("PRICE_DIVERGENCE");
      else expect(() => checkRateDivergence(base, other, 200n)).not.toThrow();
    }), { numRuns: 80 });
  });
});

describe("swap refusals and attacks", () => {
  it("refuses stale, missing, non-positive, wrong-scale and future prices", () => {
    expect(() => buildSwapTerms({ quote, prices: prices({ reflector: { xlmUsd: { atoms: XLM_14, decimals: 14, feedTime: NOW - 601n } } }), slippageBps: 50, now: NOW })).toThrow("PRICE_STALE");
    expect(() => buildSwapTerms({ quote, prices: prices({ reflector: { xlmUsd: { atoms: XLM_14, decimals: 14, feedTime: NOW - 600n } } }), slippageBps: 50, now: NOW })).not.toThrow();
    expect(() => buildSwapTerms({ quote, prices: prices({ reflector: { usdcUsd: { atoms: USDC_14, decimals: 14, feedTime: NOW - 601n } } }), slippageBps: 50, now: NOW })).toThrow("PRICE_STALE");
    expect(() => buildSwapTerms({ quote, prices: prices({ chainlink: { xlmUsd: { atoms: XLM_18, decimals: 18, feedTime: NOW - 14_401n } } }), slippageBps: 50, now: NOW })).toThrow("PRICE_STALE");
    expect(() => buildSwapTerms({ quote, prices: prices({ chainlink: { xlmUsd: { atoms: XLM_18, decimals: 18, feedTime: NOW - 14_400n } } }), slippageBps: 50, now: NOW })).not.toThrow();
    expect(() => buildSwapTerms({ quote, prices: prices({ chainlink: { usdcUsd: { atoms: USDC_18, decimals: 18, feedTime: NOW - 90_001n } } }), slippageBps: 50, now: NOW })).toThrow("PRICE_STALE");
    expect(() => buildSwapTerms({ quote, prices: prices({ chainlink: { usdcUsd: { atoms: USDC_18, decimals: 18, feedTime: NOW - 90_000n } } }), slippageBps: 50, now: NOW })).not.toThrow();
    expect(() => buildSwapTerms({ quote, prices: prices({ reflector: { xlmUsd: { atoms: XLM_14, decimals: 14, feedTime: NOW + 60n } } }), slippageBps: 50, now: NOW })).toThrow("PRICE_INVALID");
    expect(() => buildSwapTerms({ quote, prices: { ...prices(), reflector: undefined as unknown as PriceSet }, slippageBps: 50, now: NOW })).toThrow("PRICE_MISSING");
    expect(() => buildSwapTerms({ quote, prices: prices({ reflector: { xlmUsd: undefined as unknown as PriceSet["xlmUsd"] } }), slippageBps: 50, now: NOW })).toThrow("PRICE_MISSING");
    for (const atoms of [0n, -1n, I128_MAX + 1n]) {
      expect(() => buildSwapTerms({ quote, prices: prices({ reflectorXlm: atoms }), slippageBps: 50, now: NOW })).toThrow("PRICE_INVALID");
    }
    expect(() => buildSwapTerms({ quote, prices: prices({ reflector: { xlmUsd: { atoms: XLM_14, decimals: 7, feedTime: NOW - 100n } } }), slippageBps: 50, now: NOW })).toThrow("PRICE_INVALID");
  });

  it("refuses prices more than 200 bps apart and accepts exactly 200 bps", () => {
    const over = XLM_18 * 10_201n / 10_000n; // 201 bps, exact
    expect(XLM_18 * 10_201n % 10_000n).toBe(0n);
    const r = (p: SwapPrices) => resolveOracleRate(p, "XLM_TO_USDC", NOW, NOW - 10n);
    expect(() => r(prices({ chainlinkXlm: over }))).toThrow("PRICE_DIVERGENCE");
    expect(() => r(prices({ chainlinkXlm: XLM_18 * 10_200n / 10_000n }))).not.toThrow();
    expect(() => r(prices({ chainlinkUsdc: USDC_18 * 10_200n / 10_000n }))).not.toThrow();
    expect(() => r(prices({ chainlinkUsdc: USDC_18 * 10_201n / 10_000n }))).toThrow("PRICE_DIVERGENCE");
    expect(() => r(prices({ chainlinkXlm: XLM_18 * 9_799n / 10_000n }))).toThrow("PRICE_DIVERGENCE");
  });

  it("refuses stale or future quotes, bad clocks, bad expiry and bad slippage", () => {
    expect(() => buildSwapTerms({ quote: quoteFor("XLM_TO_USDC", 1_000n * U, { closeTime: NOW - 61n }), prices: prices(), slippageBps: 50, now: NOW })).toThrow("STALE_QUOTE");
    expect(() => buildSwapTerms({ quote: quoteFor("XLM_TO_USDC", 1_000n * U, { closeTime: NOW + 61n }), prices: prices(), slippageBps: 50, now: NOW })).toThrow("QUOTE_FROM_FUTURE");
    expect(() => buildSwapTerms({ quote, prices: prices(), slippageBps: 50, now: 0n })).toThrow("CLOCK_INVALID");
    for (const ttlSeconds of [0n, -1n, MAX_TERM_TTL_SECONDS + 1n, 60 as unknown as bigint]) {
      expect(() => buildSwapTerms({ quote, prices: prices(), slippageBps: 50, now: NOW, ttlSeconds })).toThrow("EXPIRY_INVALID");
    }
    for (const slippageBps of [-1, 1.5, MAX_SLIPPAGE_BPS + 1, 10_000, Number.NaN]) {
      expect(() => buildSwapTerms({ quote, prices: prices(), slippageBps, now: NOW })).toThrow("SLIPPAGE_INVALID");
    }
  });

  it("refuses wrong token order, wrong tokens, decimals, pool, code, index and off-oracle quotes", () => {
    const base = { prices: prices(), slippageBps: 50, now: NOW };
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, token0: TOKEN1, token1: TOKEN0 } })).toThrow("TOKEN_ORDER_MISMATCH");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, token1: TOKEN0 } })).toThrow("TOKEN_MISMATCH");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, decimals0: 6 } })).toThrow("TOKEN_DECIMALS_MISMATCH");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, feeBps: 10 } })).toThrow("POOL_MISMATCH");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, tickSpacing: 20 } })).toThrow("POOL_MISMATCH");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, pool: TOKEN1 } })).toThrow("POOL_MISMATCH");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, codeHash: "b".repeat(64) } })).toThrow("CODE_MISMATCH");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, inIndex: 0, outIndex: 1 } })).toThrow("QUOTE_INVALID");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, tokenIn: TOKEN0 } })).toThrow("TOKEN_MISMATCH");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, direction: "USDC_TO_XLM" } })).toThrow("QUOTE_INVALID");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, direction: "SIDEWAYS" as Direction } })).toThrow("DIRECTION_INVALID");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, amountOut: quote.amountOut / 2n } })).toThrow("QUOTE_TOO_LOW");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, amountOut: quote.amountOut * 2n } })).toThrow("QUOTE_TOO_HIGH");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, amountIn: I128_MAX + 1n } })).toThrow("AMOUNT_OUT_OF_RANGE");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, amountIn: 0n } })).toThrow("ZERO_AMOUNT");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, amountIn: -1n } })).toThrow("AMOUNT_NEGATIVE");
  });

  it("refuses a thin, empty or over-used pool", () => {
    const base = { prices: prices(), slippageBps: 50, now: NOW };
    const lowReserve = MIN_POOL_RESERVE_ATOMS - 1n;
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, reserve0: lowReserve, reserveOut: lowReserve } })).toThrow("THIN_POOL");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, reserve1: 0n, reserveIn: 0n } })).toThrow("THIN_POOL");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, activeLiquidity: 0n } })).toThrow("THIN_POOL");
    expect(MAX_POOL_INPUT_SHARE_BPS).toBe(1_000n);
    expect(MAX_POOL_OUTPUT_SHARE_BPS).toBe(9_000n);
    const thinIn = quote.amountIn * 9n; // amountIn becomes >10% of this reserve
    expect(quote.amountIn * BPS > thinIn * MAX_POOL_INPUT_SHARE_BPS).toBe(true);
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, reserveIn: thinIn, reserve1: thinIn } })).toThrow("THIN_POOL");
    const big = quoteFor("XLM_TO_USDC", 10_000n * U);
    const tightOut = big.amountOut + 1n;
    expect(() => buildSwapTerms({ ...base, quote: { ...big, reserve0: tightOut, reserveOut: tightOut } })).toThrow("THIN_POOL");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, reserveIn: quote.reserveIn + 1n } })).toThrow("QUOTE_INVALID");
  });

  it("refuses finished swaps that do not match the signed terms", () => {
    const terms = baseTerms();
    const bad = (overrides: Partial<FinishedSwap>) => () => verifyFinishedSwap(terms, finished(terms, overrides));
    expect(bad({ pool: TOKEN0 })).toThrow("SWAP_ROUTE_MISMATCH");
    expect(bad({ codeHash: "b".repeat(64) })).toThrow("SWAP_ROUTE_MISMATCH");
    expect(bad({ direction: "USDC_TO_XLM" })).toThrow("SWAP_ROUTE_MISMATCH");
    expect(bad({ tokenIn: TOKEN0 })).toThrow("SWAP_ROUTE_MISMATCH");
    expect(bad({ tokenOut: TOKEN1 })).toThrow("SWAP_ROUTE_MISMATCH");
    expect(bad({ inIndex: 0, outIndex: 1 })).toThrow("SWAP_ROUTE_MISMATCH");
    expect(bad({ inputAmount: terms.exactInput - 1n })).toThrow("SWAP_INPUT_MISMATCH");
    expect(bad({ outputAmount: 0n })).toThrow("SWAP_OUTPUT_BELOW_MIN");
    expect(bad({ outputAmount: terms.minOutput - 1n })).toThrow("SWAP_OUTPUT_BELOW_MIN");
    expect(bad({ outputAmount: terms.maxOutput + 1n })).toThrow("SWAP_OUTPUT_ABOVE_MAX");
    expect(bad({ closeTime: terms.expiry + 1n })).toThrow("SWAP_EXPIRED");
    expect(bad({ closeTime: 0n })).toThrow("FINISHED_SWAP_INVALID");
    expect(bad({ outputAmount: -1n })).toThrow("FINISHED_SWAP_INVALID");
    // Even with min/max tampered, the rational price bounds still refuse an off-bound execution price.
    const tampered = { ...terms, minOutput: 1n, maxOutput: terms.maxOutput * 10n };
    expect(() => verifyFinishedSwap(tampered, finished(terms, { outputAmount: 1n }))).toThrow("SWAP_PRICE_OUT_OF_BOUNDS");
    // A conversion of the wrong asset is never accepted as this swap (no hidden conversion).
    expect(finishedSwapMatches(terms, finished(terms, { tokenOut: TOKEN1, outputAmount: terms.quotedOutput }))).toBe(false);
  });

  it("keeps swaps an explicit, disabled-by-default route with no fallback venue", () => {
    expect(DEFAULT_FLAGS).toEqual({ swaps: false });
    const off = swapRoute();
    expect(off).toMatchObject({
      enabled: false, code: "ROUTE_DISABLED", reason: "FEATURE_FLAG_OFF", provider: "aquarius",
      venue: AQUARIUS_POOL, venues: [AQUARIUS_POOL], fallbacks: [], explicitStep: true, hiddenConversion: false,
    });
    expect(() => assertSwapRoute()).toThrow("ROUTE_DISABLED");
    expect(() => assertSwapRoute({ flags: DEFAULT_FLAGS })).toThrow("ROUTE_DISABLED");
    const on = swapRoute({ flags: { swaps: true } });
    expect(on).toMatchObject({ enabled: true, venues: [AQUARIUS_POOL], fallbacks: [] });
    expect(() => assertSwapRoute({ flags: { swaps: true } })).not.toThrow();
    const blocked = swapRoute({ flags: { swaps: true }, blockedBy: "POOL_KILLED" });
    expect(blocked).toMatchObject({ enabled: false, code: "BLOCKED_PROVIDER", reason: "POOL_KILLED", fallbacks: [] });
    expect(() => assertSwapRoute({ flags: { swaps: true }, blockedBy: "READ_FAILED" })).toThrow("BLOCKED_PROVIDER");
    expect(baseTerms()).toMatchObject({ kind: "SWAP", visible: true });
  });

  it("refuses a quote with a non-canonical or missing shape without reading it as zero", () => {
    const base = { prices: prices(), slippageBps: 50, now: NOW };
    expect(() => buildSwapTerms({ ...base, quote: undefined as unknown as PoolQuote })).toThrow("QUOTE_INVALID");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, amountIn: "100" as unknown as bigint } })).toThrow("AMOUNT_NOT_CANONICAL");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, amountOut: 0n } })).toThrow("ZERO_AMOUNT");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, closeTime: 0n } })).toThrow("QUOTE_INVALID");
    expect(() => buildSwapTerms({ ...base, quote: { ...quote, ledger: 0 } })).toThrow("QUOTE_INVALID");
    expect(MAX_PRICE_DEVIATION_BPS).toBe(200n);
  });
});
