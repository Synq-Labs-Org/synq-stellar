import { describe, expect, it } from "vitest";
import { levelFor, NEEDS, type Need, type Signals, type Source } from "../../src/level/index.ts";

const NOW = new Date("2026-12-25T14:00:00Z");
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const SOURCES: Source[] = ["LEDGER", "PRICES", "POOL", "RECORDS", "RATES", "BRIDGE"];
const signals = (over: Partial<Signals> = {}): Signals => ({ switchedOff: false, budgetUsed: 0, model: "UP", down: new Set(), savedAt: ago(1), ...over });
const all = new Set(SOURCES);

describe("the level of one question", () => {
  it("is everything when everything works", () => {
    expect(levelFor("GROUP_HOLDS", signals(), NOW)).toEqual({ facts: "ALL_FRESH", voice: "FULL", level: 1, missing: [], savedAt: null });
  });

  it("never lets an outage stand between a person and leaving", () => {
    expect(levelFor("LEAVE", signals({ down: all, savedAt: null }), NOW)).toMatchObject({ facts: "ALL_FRESH", level: 1, missing: [] });
  });

  it.each<[Need, Source, number]>([
    ["GROUP_VALUE", "PRICES", 2], ["GROUP_HOLDS", "PRICES", 1], ["CAN_COME_OUT", "POOL", 2], ["MY_DEPOSIT", "BRIDGE", 2], ["RULES", "LEDGER", 1],
  ])("counts for %s only what it needs, here without %s", (need, down, level) => {
    expect(levelFor(need, signals({ down: new Set([down]) }), NOW).level).toBe(level);
  });

  it("shows saved figures for a day and no longer", () => {
    const down = new Set<Source>(["LEDGER"]);
    expect(levelFor("MY_SHARE", signals({ down, savedAt: ago(24) }), NOW)).toMatchObject({ facts: "SAVED_FIGURES", level: 3, savedAt: ago(24) });
    for (const savedAt of [ago(24.001), null]) {
      expect(levelFor("MY_SHARE", signals({ down, savedAt }), NOW)).toMatchObject({ facts: "WORDS_ONLY", level: 6, savedAt: null });
    }
  });

  it.each<[Partial<Signals>, string, number]>([
    [{ budgetUsed: 0.79 }, "FULL", 1], [{ budgetUsed: 0.8 }, "SHORT", 4], [{ model: "SLOW" }, "SHORT", 4], [{ budgetUsed: 1 }, "FIXED", 5],
    [{ model: "DOWN" }, "FIXED", 5], [{ switchedOff: true, model: "DOWN" }, "OFF", 7],
  ])("lets who can speak follow %j", (over, voice, level) => {
    expect(levelFor("GROUP_HOLDS", signals(over), NOW)).toMatchObject({ voice, level });
  });

  it("never gets better when something more fails, in ten thousand failures and recoveries", () => {
    let seed = 7;
    const random = (n: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % n; };
    const needs = Object.keys(NEEDS) as Need[];
    for (let i = 0; i < 10_000; i++) {
      const need = needs[random(needs.length)]!;
      const before = signals({
        switchedOff: random(10) === 0, budgetUsed: random(12) / 10, model: (["UP", "SLOW", "DOWN"] as const)[random(3)]!,
        down: new Set(SOURCES.filter(() => random(4) === 0)), savedAt: [null, ago(1), ago(30)][random(3)]!,
      });
      const worse = { ...before, down: new Set([...before.down, SOURCES[random(SOURCES.length)]!]) };
      const [a, b] = [levelFor(need, before, NOW), levelFor(need, worse, NOW)];
      expect(b.level).toBeGreaterThanOrEqual(a.level);
      expect(b.missing.length).toBeGreaterThanOrEqual(a.missing.length);
      if (a.missing.length > 0) expect(a.facts).not.toBe("ALL_FRESH");
    }
  });
});
