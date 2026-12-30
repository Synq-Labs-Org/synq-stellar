import { describe, expect, it } from "vitest";
import { brief, moneyMap, type MapInput } from "../src/lib/map.ts";
import { memberColours } from "../src/lib/colours.ts";

const members = ["a", "b", "c"].map((userId) => ({ userId, displayName: userId.toUpperCase(), role: "MEMBER" as const, smartAccount: null }));
const vault = { groupId: "g", quality: "OK", evidence: "LOCAL_UNIT", pending: [], confirmed: {
  ledger: 1, observedAt: "2026-12-23T10:00:00.000Z", navAtoms: "3000000000", liquidAtoms: "3000000000", reservedExitAtoms: "0",
  totalShares: "300", myShares: "100", myLockedShares: "0" } } as MapInput["vault"];
const shares = { groupId: "g", evidence: "LOCAL_UNIT", totalShares: "300", members: members.map((m) => ({ userId: m.userId, shares: "100" })) } as MapInput["shares"];
const input: MapInput = { me: "b", members, vault, vaultError: null, shares, holdings: null, proposal: null, minLiquidBps: null };

describe("money map", () => {
  it("gives the first three members different colours, you first", () => {
    expect([...memberColours(members, "b")]).toEqual([["b", 0], ["a", 1], ["c", 2]]);
    expect(moneyMap(input).sources.map((s) => [s.name, s.colour])).toEqual([["You", 0], ["A", 1], ["C", 2]]);
  });

  it("leaves what is not known as null, never zero, and draws nothing to scale", () => {
    const model = moneyMap({ ...input, vault: null });
    expect(model.pool).toBeNull();
    expect(model.sources.map((s) => s.atoms)).toEqual([null, null, null]);
    expect(model.drawSources).toBe(false);
  });

  it("does not trust a stale reading", () => {
    const model = moneyMap({ ...input, vault: { ...vault!, quality: "STALE" } });
    expect(model.pool).toBeNull();
    expect(model.notes).toContain("Data quality: STALE. Do not rely on these values.");
  });

  it("shows no share when the members do not add up", () => {
    const model = moneyMap({ ...input, shares: { ...shares!, totalShares: "200" } });
    expect(model.sources.map((s) => s.atoms)).toEqual([null, null, null]);
    expect(model.drawSources).toBe(false);
  });

  it("shows every digit and never rounds a figure up or cuts it short", () => {
    expect(brief(99_999_999n)).toBe("9.9999999");
    expect(brief(19_999_999n)).toBe("1.9999999");
    expect(brief(1n)).toBe("0.0000001");
    expect(brief(150_000_000n)).toBe("15.00");
    expect(brief(12_345_000_000n)).toBe("1,234.50");
  });
});
