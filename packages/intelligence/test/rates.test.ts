import { describe, expect, it } from "vitest";
import * as m from "../src/index.ts";

const Y = m.YEAR_SECS;
const fees = { entryBps: 0, exitBps: 0, performanceBps: 0 };
const year = { holdingSecs: Y, now: 1_000n };
const tenPercent = m.WAD / 10n;
const apr: m.RateQuote = { id: "apr", type: "APR", rateWad: tenPercent, basisSecs: Y, compounding: { mode: "SIMPLE" }, fees };
const apy: m.RateQuote = { id: "apy", type: "APY", rateWad: tenPercent, basisSecs: Y, fees };
const fixed: m.RateQuote = { id: "fixed", type: "FIXED_MATURITY", returnToMaturityWad: tenPercent / 2n, maturity: 1_000n + Y / 2n, fees };
const near = (a: bigint, b: bigint) => expect(a - b <= 1n && b - a <= 1n).toBe(true);

describe("P07-T05 rate normalization", () => {
  it("P07-T05 does not treat APR as APY", () => {
    expect(m.netReturn(apr, year).netWad).toBe(tenPercent);
    expect(m.netReturn(apy, year).netWad).toBe(tenPercent);
    const half = { ...year, holdingSecs: Y / 2n };
    expect(m.netReturn(apr, half).netWad).toBe(tenPercent / 2n);
    near(m.netReturn(apy, half).netWad, 48_808_848_170_151_546n); // sqrt(1.1) - 1
    const monthly: m.RateQuote = { ...apr, type: "APR", compounding: { mode: "PERIODIC", periodSecs: Y / 12n } };
    near(m.netReturn(monthly, year).netWad, 104_713_067_441_297_241n); // (1 + 0.1/12)^12 - 1
  });
  it("P07-T05 applies fees and keeps incentives apart from organic yield", () => {
    const quote: m.RateQuote = { ...apr, incentiveAprWad: tenPercent, fees: { entryBps: 100, exitBps: 100, performanceBps: 1_000 } };
    const out = m.netReturn(quote, year);
    expect(out.organicGrossWad).toBe(tenPercent);
    expect(out.incentiveWad).toBe(tenPercent);
    expect(out.netWad).toBe(68_309_000_000_000_000n); // 1.09 * 0.99 * 0.99 - 1
  });
  it.each<[string, m.RateQuote]>([
    ["RATE_MISSING_PERIOD", { id: "x", type: "APR", rateWad: tenPercent, compounding: { mode: "SIMPLE" }, fees }],
    ["RATE_MISSING_PERIOD", { id: "x", type: "APR", rateWad: tenPercent, basisSecs: Y, fees }],
    ["RATE_MISSING_PERIOD", { id: "x", type: "APY", rateWad: tenPercent, fees }],
    ["RATE_MISSING_FEE", { id: "x", type: "APY", rateWad: tenPercent, basisSecs: Y }],
    ["RATE_MISSING_MATURITY", { id: "x", type: "FIXED_MATURITY", returnToMaturityWad: 1n, fees }],
  ])("P07-T05 refuses to compare: %s", (expected, quote) => {
    expect(() => m.compareRates([apr, quote], year)).toThrow(expected);
  });
  it("P07-T05 does not assume a fixed-maturity return before maturity or reinvestment after it", () => {
    expect(() => m.netReturn(fixed, { holdingSecs: Y / 4n, now: 1_000n })).toThrow("RATE_HOLDING_BEFORE_MATURITY");
    expect(() => m.netReturn(fixed, { holdingSecs: Y, now: 1_000n + Y })).toThrow("RATE_MATURED");
    expect(m.netReturn(fixed, year).netWad).toBe(tenPercent / 2n);
  });
  it("P07-T05 ranks by net return over the same holding period", () => {
    // 5% over six months is above 10% APR held for a year only if it were annualised; over one year it is below.
    expect(m.compareRates([fixed, apr], year).map((r) => r.id)).toEqual(["apr", "fixed"]);
  });
  it("P07-T05 refuses a return too large to represent", () => {
    expect(() => m.netReturn({ ...apy, type: "APY", rateWad: 100n * m.WAD }, { holdingSecs: 100n * Y, now: 0n })).toThrow("RATE_OUT_OF_RANGE");
  });
});
