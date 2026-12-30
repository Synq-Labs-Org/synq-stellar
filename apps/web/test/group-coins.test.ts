import { describe, expect, it } from "vitest";
import { coinsOf } from "../src/lib/asset-groups.ts";
import { bothCoins } from "../src/views/asset-groups/parts.tsx";

describe("a group's figures", () => {
  it("name only the coins the group holds", () => {
    expect(bothCoins([0n, 50_000_000n], coinsOf("XLM_ONLY"))).toBe("5 XLM");
    expect(bothCoins([10_000_000n, 0n], coinsOf("MIXED"))).toBe("1 USDC and 0 XLM");
  });
});
