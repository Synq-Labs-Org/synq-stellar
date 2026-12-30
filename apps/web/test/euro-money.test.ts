import { describe, expect, it } from "vitest";
import type { AssetBalances, AssetHolders } from "@sync-stellar/schemas";
import { euroRows, euros } from "../src/views/asset-groups/euro-money.ts";

const UNIT = 10_000_000n;
const atoms = (euro: bigint) => String(euro * UNIT);
const people = [
  { userId: "a", displayName: "Ada", smartAccount: "CA" }, { userId: "m", displayName: "Me", smartAccount: "CM" },
  { userId: "n", displayName: "No account yet", smartAccount: null },
];
const balances = (held: bigint, total: bigint, mine: bigint): AssetBalances => ({
  totalShares: atoms(total), assets: [{ asset: "EURC", heldAtoms: atoms(held) }], me: { claim: { usdcAtoms: atoms(mine), xlmAtoms: "0" } },
}) as unknown as AssetBalances;
const holders = (...list: [string, bigint][]): AssetHolders => ({
  holders: list.map(([address, euro]) => ({ address, userId: null, sharesAtoms: atoms(euro) })),
}) as unknown as AssetHolders;

describe("a euro vault's figures", () => {
  it("writes euros with their own sign", () => {
    expect([euros(0n), euros(125_000_000n), euros(12_000n * UNIT)]).toEqual(["€0", "€12.5", "€12,000"]);
  });
  it("puts the reader first, with the contract's figure, and others by their shares of what is held", () => {
    const rows = euroRows(people, "m", balances(420n, 420n, 140n), holders(["CA", 180n], ["CM", 140n], ["CGONE", 100n]));
    expect(rows.map((r) => [r.name, r.atoms])).toEqual([["You", 140n * UNIT], ["Ada", 180n * UNIT], ["No account yet", 0n], ["Former member", 100n * UNIT]]);
  });
  it("rounds another's part down and shows 0 for an empty vault", () => {
    expect(euroRows(people, "m", balances(1n, 3n, 0n), holders(["CA", 1n]))[1]!.atoms).toBe(3_333_333n);
    expect(euroRows(people, "m", balances(0n, 0n, 0n), holders())[1]!.atoms).toBe(0n);
  });
  it("says nothing it did not read", () => {
    expect(euroRows(people, "m", null, null).map((r) => r.atoms)).toEqual([null, null, null]);
    expect(euroRows(people, "m", balances(420n, 420n, 140n), null).map((r) => r.atoms)).toEqual([140n * UNIT, null, null]);
  });
});
