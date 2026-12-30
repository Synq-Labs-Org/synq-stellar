import { describe, expect, it } from "vitest";
import { PINNED_ORACLE, PINNED_POOL_CODE, sourcesMatch, type AssetGroup, type OracleConfig } from "../src/index.ts";

const group = (mode: AssetGroup["mode"], pricedAllowed = false) => ({ mode, pricedAllowed }) as AssetGroup;

describe("the pinned price sources", () => {
  it("is the Blend pool code the adapter is pinned to", () => {
    expect(PINNED_POOL_CODE).toBe("a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e");
  });
  it("accepts exactly them, with the recorded switch", () => {
    expect(sourcesMatch(group("MIXED"), { pricedDeposit: false, oracles: [PINNED_ORACLE] }, PINNED_ORACLE)).toBe(true);
    expect(sourcesMatch(group("MIXED", true), { pricedDeposit: true, oracles: [PINNED_ORACLE] }, PINNED_ORACLE)).toBe(true);
    expect(sourcesMatch(group("USDC_ONLY"), { pricedDeposit: false, oracles: [] }, PINNED_ORACLE)).toBe(true);
  });
  it("refuses a change of any one of them, a second entry, none, or another switch", () => {
    for (const field of Object.keys(PINNED_ORACLE) as (keyof OracleConfig)[]) {
      expect(sourcesMatch(group("MIXED"), { pricedDeposit: false, oracles: [{ ...PINNED_ORACLE, [field]: "0".repeat(64) }] }, PINNED_ORACLE), field).toBe(false);
    }
    for (const found of [{ pricedDeposit: false, oracles: [] }, { pricedDeposit: false, oracles: [PINNED_ORACLE, PINNED_ORACLE] }, { pricedDeposit: true, oracles: [PINNED_ORACLE] }]) {
      expect(sourcesMatch(group("MIXED"), found, PINNED_ORACLE)).toBe(false);
    }
    expect(sourcesMatch(group("MIXED"), { pricedDeposit: false, oracles: [PINNED_ORACLE] }, null)).toBe(false);
    expect(sourcesMatch(group("XLM_ONLY"), { pricedDeposit: false, oracles: [PINNED_ORACLE] }, PINNED_ORACLE)).toBe(false);
  });
});
