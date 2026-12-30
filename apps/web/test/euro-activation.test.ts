import { describe, expect, it } from "vitest";
import { namesOwnContracts } from "../src/lib/asset-groups-terms.ts";
import { TOKENS } from "../src/lib/pins.ts";

const contracts = { vault: "V", authority: "A" };
const rules = (usdc: string) => ({ vault: "V", authority: "A", usdc, xlm: TOKENS.XLM }) as Parameters<typeof namesOwnContracts>[0];

describe("putting rules into effect", () => {
  it("takes EURC for a euro group only, and USDC for the others only", () => {
    expect(namesOwnContracts(rules(TOKENS.EURC), contracts, "EURC_ONLY")).toBe(true);
    expect(namesOwnContracts(rules(TOKENS.USDC), contracts, "EURC_ONLY")).toBe(false);
    expect(namesOwnContracts(rules(TOKENS.USDC), contracts, "MIXED")).toBe(true);
    expect(namesOwnContracts(rules(TOKENS.EURC), contracts, "USDC_ONLY")).toBe(false);
  });
});
