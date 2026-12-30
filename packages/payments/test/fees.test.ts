import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { mulDivCeil, quoteFee, quoteHash, STROOPS_PER_XLM, type FeeConfig } from "../src/index.ts";
import { feeConfig, hex, prices } from "./fixtures.ts";

const NOW = 2_000_000_000;
const quote = (over: { config?: FeeConfig; mode?: "XLM" | "USDC"; max?: string; prices?: ReturnType<typeof prices> } = {}) =>
  quoteFee({ config: over.config ?? feeConfig(), routeId: "ROUTER_PAY", mode: over.mode ?? "XLM", termsHash: hex("terms"),
    maxFeeAtoms: over.max ?? "100000000", now: NOW, ledger: 1000, prices: over.prices ?? prices(NOW) });

describe("fee quotes", () => {
  it("round up, so no quote is below the cost with its margin, and never by a whole atom", () => {
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 10n ** 20n }), fc.bigInt({ min: 0n, max: 10n ** 12n }), fc.bigInt({ min: 1n, max: 10n ** 12n }), (a, b, d) => {
      const q = mulDivCeil(a, b, d);
      expect(q * d >= a * b).toBe(true);
      expect(q === 0n || (q - 1n) * d < a * b).toBe(true);
    }));
  });

  it("is exact in XLM and USDC for any measurement, margin and price, within floor and cap", () => {
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: 10n ** 9n }), fc.bigInt({ min: 0n, max: 20_000n }), fc.bigInt({ min: 1n, max: 10n ** 9n }), fc.constantFrom("XLM" as const, "USDC" as const), (measured, margin, rate, mode) => {
      const config = feeConfig({
        routes: { ROUTER_PAY: { bidStroops: measured, measurement: "fixture" } }, marginBps: margin,
        xlm: { floorAtoms: 1000n, capAtoms: 10n ** 18n }, usdc: { floorAtoms: 1000n, capAtoms: 10n ** 18n },
      });
      const q = quote({ config, mode, max: (10n ** 18n).toString(), prices: prices(NOW, rate, rate) });
      const cost = BigInt(q.costStroops);
      expect(cost * 10_000n >= measured * (10_000n + margin)).toBe(true);
      const due = mode === "XLM" ? cost : mulDivCeil(cost, rate, STROOPS_PER_XLM);
      expect(BigInt(q.atoms)).toBe(due > 1000n ? due : 1000n);
    }));
  });

  it("records every number it used and expires", () => {
    const q = quote({ mode: "USDC" });
    expect(q).toMatchObject({ atoms: "30000", costStroops: "120000", bidStroops: "100000", marginBps: "2000", floorAtoms: "1000", capAtoms: "5000000", quotedAt: NOW, expiresAt: NOW + 120, expiresLedger: 1024 });
    expect(q.prices).toHaveLength(2);
    expect(quoteHash(q)).not.toBe(quoteHash({ ...q, atoms: "30001" }));
  });

  it("converts at the dearer of two agreeing prices", () => {
    expect(quote({ mode: "USDC", prices: prices(NOW, 2_500_000n, 2_540_000n) }).atoms).toBe("30480");
  });

  it("refuses a USDC quote on a stale, divergent, single or missing price and offers XLM or self-paid", () => {
    const stale = prices(NOW).map((p, i) => (i ? p : { ...p, observedAt: NOW - 61 }));
    const future = prices(NOW).map((p, i) => (i ? p : { ...p, observedAt: NOW + 6 }));
    const cases: [ReturnType<typeof prices>, string][] = [
      [stale, "PRICE_STALE"], [future, "PRICE_STALE"], [prices(NOW, 2_500_000n, 2_560_000n), "PRICE_DIVERGENT"],
      [[prices(NOW)[0]!, prices(NOW)[0]!], "PRICE_UNAVAILABLE"], [[], "PRICE_UNAVAILABLE"], [prices(NOW, 0n, 0n), "PRICE_UNAVAILABLE"],
    ];
    for (const [given, code] of cases) {
      expect(() => quote({ mode: "USDC", prices: given })).toThrowError(expect.objectContaining({ code, detail: { alternatives: "XLM,SELF_XLM" } }));
      // XLM needs no price.
      expect(quote({ mode: "XLM", prices: given }).atoms).toBe("120000");
    }
  });

  it("refuses over the hard cap or the person's maximum instead of clamping", () => {
    expect(() => quote({ config: feeConfig({ xlm: { floorAtoms: 1n, capAtoms: 119_999n } }) })).toThrow("FEE_CAP_EXCEEDED");
    expect(() => quote({ max: "119999" })).toThrow("FEE_ABOVE_APPROVED_MAXIMUM");
    expect(quote({ max: "120000" }).atoms).toBe("120000");
    expect(() => quote({ config: feeConfig({ routes: {} }) })).toThrow("FEE_NOT_MEASURED");
    expect(() => quote({ config: feeConfig({ routes: { ROUTER_PAY: { bidStroops: 0n, measurement: "f" } } }) })).toThrow("FEE_CONFIG_INVALID");
  });
});
