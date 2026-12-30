/**
 * LOCAL_UNIT. The figures a card's picture is drawn from: they are the ones its sentences say, a figure that is not
 * known is never zero, and a long time is thinned without losing a fall.
 */
import { describe, expect, it } from "vitest";
import { makeCard, type CardDraft } from "../../../packages/assistant/src/check/cards.ts";
import { ISSUER_STATES, MOST_POINTS, newTurnSalt, type Card } from "../../../packages/assistant/src/shapes/index.ts";
import { testMoney } from "../../../packages/intelligence/src/index.ts";
import { KNOWN_COINS, type KnownCoin } from "../../../packages/registry/src/known-coins.ts";
import { coinCards } from "../src/assistant/coins.ts";
import { lookBackCard } from "../src/assistant/look-back.ts";
import type { CoinReading, DayRecord, MarketRecords, PriceRow } from "../src/assistant/market-records.ts";
import { optionsCard, workOut, type Reading } from "../src/assistant/options.ts";
import { amount } from "../src/assistant/tools/kit.ts";

const NOW = 1_798_286_400n;
const DAY = 86_400n;
const UNIT = 10_000_000n;
const WAD = 10n ** 18n;
const whole = (draft: CardDraft) => makeCard(draft, newTurnSalt(), 0);

type Rules = Exclude<Reading["input"]["rules"], null | "NOT_READ">;
const rules = (over: Partial<Rules> = {}): Rules => ({
  cashKeptBps: 6_000n, poolShareBps: 4_000n, otherPoolsShareBps: 0n, perPeriodAtoms: 20n * UNIT, atOnceAtoms: 20n * UNIT, inTotalAtoms: 80n * UNIT,
  agentEndsAt: NOW + 10n * DAY, rulesEndAt: NOW + 90n * DAY, paused: false, agentStopped: false, ...over,
});
function reading(over: { free?: bigint; lent?: bigint; payable?: bigint; rules?: Reading["input"]["rules"]; unread?: boolean } = {}): Reading {
  const { free = 200n * UNIT, lent = 0n } = over;
  return {
    input: {
      now: NOW, coin: "USDC", periodSecs: DAY, moveFeeAtoms: 0n,
      holdings: over.unread ? null : {
        free: testMoney("USDC", free), earmarked: testMoney("USDC", 0n), positions: lent === 0n ? [] : [{ pool: "P", value: testMoney("USDC", lent) }],
        totalShares: 200n * UNIT, lockedShares: 0n, readAt: NOW,
      },
      pool: { address: "P", takesDeposits: true, supplyAprWad: WAD / 100n, freeAtoms: over.payable ?? 1_000_000n * UNIT, readAt: NOW },
      rules: over.rules === undefined ? rules() : over.rules,
    },
    basis: "b".repeat(64), coin: "USDC", mode: "USDC_ONLY", pool: "P", rulesHash: null, asAt: "2026-12-26T12:00:00.000Z",
  };
}
type Options = Extract<Card, { type: "OPTIONS" }>;
const options = (of: Reading, asked: bigint | null = null) =>
  (whole(optionsCard(of, workOut(of, 30n, asked), { days: { days: 30, words: null }, own: asked === null ? null : { words: "40%", by: "Ada" } })) as Options).body;
const usdc = (atoms: string | null) => amount(BigInt(atoms!), "USDC");

describe("the figures of the options", () => {
  it("says on the first row what today's rules still let the agent lend, and holds it to be at risk", () => {
    const [now] = options(reading()).options;
    expect(now!.figures).toEqual({ cashBps: 10_000, cash: "2000000000", lent: "0", mayLend: "800000000", atRisk: "800000000" });
    expect(now!.rules).toBe("AS_NOW");
    expect(now!.worst).toContain(usdc(now!.figures.mayLend));
  });

  it("are the ones the sentences say, for every option", () => {
    for (const of of [reading(), reading({ free: 150n * UNIT + 1n, lent: 50n * UNIT }), reading({ rules: null })]) {
      const { options: all } = options(of, 4_000n);
      expect(all.length).toBeGreaterThan(2);
      for (const o of all) {
        expect(o.cash).toBe(`In cash: ${usdc(o.figures.cash)}`);
        expect(o.lent).toBe(`Lent to the pool: ${usdc(o.figures.lent)}`);
        if (o.figures.atRisk !== "0") expect(o.worst).toContain(usdc(o.figures.atRisk));
        expect(BigInt(o.figures.cash!) + BigInt(o.figures.lent!)).toBe(of.input.holdings!.free.atoms + (of.input.holdings!.positions[0]?.value.atoms ?? 0n));
      }
    }
  });

  it("holds what the pool cannot give back to be at risk, though the option lends less", () => {
    const step = options(reading({ free: 0n, lent: 200n * UNIT, payable: 5n * UNIT })).options.find((o) => o.share === 10_000)!;
    expect(step.figures).toMatchObject({ lent: "0", atRisk: String(195n * UNIT) });
  });

  it("are not known, never zero, where the reading failed", () => {
    const [now, ...others] = options(reading({ unread: true })).options;
    expect(others).toEqual([]);
    expect(now!.figures).toEqual({ cashBps: null, cash: null, lent: null, mayLend: null, atRisk: null });
    const unread = options(reading({ rules: "NOT_READ" })).options[0]!;
    expect(unread.figures).toMatchObject({ cash: "2000000000", lent: "0", mayLend: null, atRisk: null });
  });

  it("says when the agent could do more than today, and never of an option that lends nothing", () => {
    const by = Object.fromEntries(options(reading(), 4_000n).options.map((o) => [o.share ?? "now", o.rules]));
    // All in cash: its last day is later than today's, but it may lend nothing until then.
    expect(by).toEqual({ now: "AS_NOW", 10000: "NEW", 7000: "MORE_POWER", 4000: "MORE_POWER" });
    const tighter = options(reading({ rules: rules({ agentEndsAt: NOW + 60n * DAY }) }), 7_000n).options.at(-1)!;
    expect(tighter.rules).toBe("NEW");
    expect(options(reading({ rules: null })).options.map((o) => o.rules)).toEqual(expect.arrayContaining(["AS_NOW", "MORE_POWER"]));
  });

  it("says how fast money moves only where there is something to choose", () => {
    expect(options(reading()).pace).toBe("At most a tenth is lent in a day.");
    expect(options(reading({ unread: true })).pace).toBeNull();
  });

  it("cannot be made with less at risk than is lent", () => {
    const of = reading();
    const draft = optionsCard(of, workOut(of, 30n, null), { days: { days: 30, words: null }, own: null }) as Extract<CardDraft, { type: "OPTIONS" }>;
    draft.body.options[1]!.figures = { ...draft.body.options[1]!.figures, lent: "200", mayLend: "0", atRisk: "100" };
    expect(() => whole(draft)).toThrow();
    draft.body.options[1]!.figures = { ...draft.body.options[1]!.figures, lent: "x", mayLend: "0", atRisk: "100" };
    expect(() => whole(draft)).toThrow(/invalid|Invalid/);
  });
});

const AT = new Date("2026-12-26T12:00:00.000Z");
const TODAY = Math.floor(AT.getTime() / 86_400_000);
const series = (count: number, of: (i: number) => bigint, more: (i: number) => Partial<DayRecord> = () => ({})): DayRecord[] =>
  Array.from({ length: count }, (_, i) => ({
    day: new Date((TODAY - count + i) * 86_400_000).toISOString().slice(0, 10), state: "OK" as const, price: of(i), decimals: 7, sources: 2, corrected: false, ...more(i),
  }));
function look(days: DayRecord[], cash = 3_000) {
  const made = lookBackCard(days, { what: cash === 0 ? "HOW_BAD" : "KEEP_CASH", coin: "XLM", amount: null, share: cash === 0 ? null : { bps: cash, words: "" }, span: { days: null, words: "ALL" } } as never, AT);
  if (!made.ok) throw new Error(made.code);
  return (whole(made.draft) as Extract<Card, { type: "LOOK_BACK" }>).body;
}

describe("the line of a look back", () => {
  it("starts at the amount, ends at the result, and marks the fall its sentence names", () => {
    const body = look(series(120, (i) => (i === 50 ? 2_000_000n : i === 80 ? 800_000n : 1_000_000n), (i) => (i === 10 ? { sources: 1 } : {})));
    const g = body.graph!;
    expect(g.from).toBe(new Date((TODAY - 120) * 86_400_000).toISOString().slice(0, 10));
    expect(g.points).toHaveLength(120);
    expect(g.points[0]).toEqual([0, 10_000, 2]);
    expect(g.points[10]).toEqual([10, 10_000, 1]);
    // 30 in cash and 70 in the coin: at twice the price 170, at eight tenths 86.
    expect([g.points[50], g.points[80]]).toEqual([[50, 17_000, 2], [80, 8_600, 2]]);
    expect(g.fall).toEqual({ bps: -4_942, high: 50, low: 80 });
    expect(body.worst).toContain("49.42% down");
    expect(g).toMatchObject({ start: "1000000000", end: "1000000000", allCoin: { end: "1000000000", fallBps: -6_000 } });
  });

  it("has no second figure where nothing was kept in cash, and no fall where there was none", () => {
    const g = look(series(100, (i) => 1_000_000n + BigInt(i)), 0).graph!;
    expect(g.allCoin).toBeNull();
    expect(g.fall).toBeNull();
  });

  it("keeps every fall of a time too long to draw day by day", () => {
    const count = 1_000;
    const dips = new Set([137, 401, 402, 871]);
    const g = look(series(count, (i) => (dips.has(i) ? 500_000n + BigInt(i) : i === 611 ? 3_000_000n : 1_000_000n))).graph!;
    expect(g.points.length).toBeLessThanOrEqual(MOST_POINTS);
    expect(g.points[0]![0]).toBe(0);
    expect(g.points.at(-1)![0]).toBe(count - 1);
    const days = new Set(g.points.map(([day]) => day));
    for (const day of [137, 401, 611, 871]) expect(days, String(day)).toContain(day);
    expect([g.points[g.fall!.high]![0], g.points[g.fall!.low]![0]]).toEqual([611, 871]);
  });

  it("is left out where the worst fall lies outside the days it would show, or nothing could be worked out", () => {
    const split = look(series(300, (i) => (i === 20 ? 9_000_000n : i === 30 ? 100_000n : 1_000_000n + BigInt(i)), (i) => (i > 100 && i < 120 ? { state: "MISSING", price: null } : {})));
    expect(split.worst).toContain("outside the days used");
    expect(split.graph).toBeNull();
    expect(look(series(20, () => 1_000_000n)).graph).toBeNull();
  });
});

const [XLM, USDC] = [KNOWN_COINS[0]!, KNOWN_COINS[1]!];
async function short(question: string, words: string, fake: { price?: PriceRow; days?: DayRecord[]; flags?: CoinReading } = {}, directory: readonly KnownCoin[] = KNOWN_COINS) {
  const records: MarketRecords = {
    price: async () => ({ newest: fake.price ?? null, agreed: null }), health: async () => new Map(), days: async () => fake.days ?? [],
    reading: async (_coin, kind) => (kind === "ISSUER_FLAGS" ? fake.flags ?? null : null), mood: async () => null, newest: async () => null,
  };
  const found = await coinCards(records, question, words, AT, directory);
  if (!found.ok) throw new Error(found.code);
  return (whole(found.drafts[0]!) as Extract<Card, { type: "COIN" }>).body;
}
const priced = (seconds: number): PriceRow => ({ value: 11_762_000_000_000n, decimals: 14, at: new Date(AT.getTime() - seconds * 1000), state: "OK", ledBy: "reflector" });

describe("the front of a coin's card", () => {
  it("has a price only when the sentence has one", async () => {
    expect((await short("what is XLM?", "XLM", { price: priced(100) })).short).toEqual({
      price: "0.1176", about: "Stellar's own coin. Its price moves freely.", low: "Worst fall in a year: not known.", power: "Nobody can freeze it.", issuer: "NONE",
    });
    expect((await short("what is XLM?", "XLM", { price: priced(5_000) })).short.price).toBeNull();
    expect((await short("what is XLM?", "XLM")).short.price).toBeNull();
  });

  it("names the worst fall and the lowest known price", async () => {
    const days = series(365, (i) => (i === 100 ? 2_000_000n : i === 200 ? 800_000n : 1_000_000n));
    expect((await short("XLM", "XLM", { days })).short.low).toBe("Worst fall in the last year: 60% down.");
    expect((await short("USDC", "USDC")).short.low).toBe("Lowest known: about 0.86, in March 2023.");
  });

  it("says who can freeze it from the newest reading of the issuer, not from the review", async () => {
    expect((await short("USDC", "USDC")).short.power).toBe("Its issuer can freeze it.");
    const detail = { ...USDC.flags!, authClawbackEnabled: true };
    const flags = { state: "OK", value: null, detail, at: AT } as unknown as CoinReading;
    expect((await short("USDC", "USDC", { flags })).short.power).toBe("Its issuer can freeze it or take it back.");
  });

  it("never calls an issuer the same as on record before the owner has confirmed the record", async () => {
    const pasted = `is ${USDC.issuer!} USDC?`;
    expect((await short("USDC", "USDC")).short.issuer).toBe("NOT_CONFIRMED");
    expect((await short(pasted, "USDC")).short.issuer).toBe("NOT_CONFIRMED");
    const confirmed = [XLM, { ...USDC, confirmedByOwner: { by: "owner", on: "2026-12-26" } as never }];
    expect((await short(pasted, "USDC", {}, confirmed)).short.issuer).toBe("SAME");
    expect((await short("USDC", "USDC", {}, confirmed)).short.issuer).toBe("PASTE");
    expect((await short("USDC GA5Z...KZVN", "USDC", {}, confirmed)).short.issuer).toBe("NOT_CHECKED");
    const moved = { state: "UNVERIFIED", value: null, detail: null, at: AT } as unknown as CoinReading;
    expect((await short(pasted, "USDC", { flags: moved }, confirmed)).short.issuer).toBe("MISMATCH");
    expect(Object.values(ISSUER_STATES).join(" ")).not.toMatch(/\b(?:real|verified|safe|genuine)\b/i);
  });
});
