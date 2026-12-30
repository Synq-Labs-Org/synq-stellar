/** LOCAL_UNIT. The sums behind the two-coin screens: whole atoms, rounded down, refused rather than rounded. */
import { expect, it } from "vitest";
import { amountProblem, atLeast, claims, coinsOf, partOf, ratioQuote, typedAtoms, workedExample } from "../src/lib/asset-groups.ts";

it("takes amounts exactly or not at all", () => {
  expect(typedAtoms("12.3456789")).toBe(123_456_789n);
  for (const bad of ["", "0", "-1", "1e3", "1,5", "0.00000001", "01"]) expect(typedAtoms(bad)).toBeNull();
  expect(amountProblem("0.00000001")).toMatch(/7 decimals/);
  expect(amountProblem("0")).toMatch(/more than nothing/);
  expect(amountProblem("")).toBeNull();
});

it("names the coins each group takes", () => {
  expect(coinsOf("USDC_ONLY")).toEqual(["USDC"]);
  expect(coinsOf("XLM_ONLY")).toEqual(["XLM"]);
  expect(coinsOf("MIXED")).toEqual(["USDC", "XLM"]);
});

it("gives the specification's mixed example back: equal halves of both coins", () => {
  // 100 USDC and 400 XLM in the group, two equal holders.
  expect(claims([1_000_000_000n, 4_000_000_000n], 1n, 2n)).toEqual([500_000_000n, 2_000_000_000n]);
});

it("shows what someone adding would get back, from the figures read now", () => {
  const example = workedExample([1_000_000_000n, 0n], 1_000_000_000n, [0n, 4_000_000_000n], 1_000_000_000n)!;
  expect(example.part).toBe("50%");
  expect(example.back).toEqual([500_000_000n, 2_000_000_000n]);
  expect(workedExample([1n, 1n], 10n, [1n, 1n], 0n)).toBeNull();
});

it("adds in the group's proportion, shares down and coins up, never above the most offered", () => {
  const quote = ratioQuote([1_000_000_000n, 3_000_000_001n], 1_000_000_000n, [100_000_000n, 1_000_000_000n])!;
  expect(quote.shares).toBe(100_000_000n);
  expect(quote.take).toEqual([100_000_000n, 300_000_001n]);
  expect(ratioQuote([0n, 0n], 0n, [5n, 7n])).toEqual({ shares: 5n, take: [5n, 7n] });
  expect(ratioQuote([0n, 0n], 0n, [5n, 0n])).toBeNull();
});

it("rounds a part and a floor down", () => {
  expect(partOf(1n, 1_000_000n)).toBe("less than 0.01%");
  expect(partOf(2n, 3n)).toBe("66.66%");
  expect(atLeast(1_000n)).toBe(995n);
});
