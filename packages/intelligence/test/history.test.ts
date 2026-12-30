import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addMoney, lookBack, MIN_LOOK_DAYS, realMoney, testMoney, type LookInput, type LookOk, type Money, type PriceDay,
} from "../src/index.ts";

const UNIT = 10_000_000n;
const day = (d: number, price: bigint, more: Partial<PriceDay> = {}): PriceDay => ({ day: BigInt(d), price, state: "OK", sources: 2n, ...more });
/** One price a day from day 0. */
const run = (prices: readonly bigint[], from = 0) => prices.map((price, i) => day(from + i, price));
const flat = (n: number, price = UNIT, from = 0) => run(Array<bigint>(n).fill(price), from);
const look = (days: readonly PriceDay[], more: Partial<LookInput> = {}): LookInput => ({
  series: { net: "MAIN", coin: "XLM", days }, amount: realMoney("USDC", 100n * UNIT), cashBps: 0n, span: null,
  lastClosedDay: days.length === 0 ? 0n : days.at(-1)!.day, ...more,
});
const good = (input: LookInput): LookOk => {
  const out = lookBack(input);
  if (!out.ok) throw new Error(out.reason);
  return out;
};
const why = (input: LookInput) => {
  const out = lookBack(input);
  return out.ok ? "OK" : out.reason;
};

describe("test money and the real market", () => {
  it("never meet in one sum", () => {
    const test = testMoney("USDC", 5n);
    const real = realMoney("USDC", 7n);
    expect(addMoney(test, testMoney("USDC", 1n))).toEqual({ net: "TEST", coin: "USDC", atoms: 6n });
    expect(addMoney(real, real)).toEqual({ net: "MAIN", coin: "USDC", atoms: 14n });
    // @ts-expect-error a sum of test money and the real market does not compile
    expect(() => addMoney(test, real)).toThrow(/MONEY_NETS_DIFFER/);
    // @ts-expect-error nor the other way round
    expect(() => addMoney(real, test)).toThrow(/MONEY_NETS_DIFFER/);
    expect(() => addMoney<"TEST" | "MAIN">(test as Money<"TEST" | "MAIN">, real)).toThrow(/MONEY_NETS_DIFFER/);
    expect(() => addMoney(test, testMoney("XLM", 1n))).toThrow(/MONEY_COINS_DIFFER/);
    for (const bad of [-1n, 5 as unknown as bigint]) expect(() => testMoney("USDC", bad)).toThrow(/MONEY_INVALID/);
  });
  it("keeps the group's balance out of a look back", () => {
    const days = flat(100);
    // @ts-expect-error the group's test money is no amount for a look back
    expect(why(look(days, { amount: testMoney("USDC", 100n) }))).toBe("NOT_REAL_MARKET");
    expect(why(look(days, { series: { net: "TEST" as never, coin: "XLM", days } }))).toBe("NOT_REAL_MARKET");
    expect(why(look(days, { amount: realMoney("XLM", 100n) }))).toBe("BAD_INPUT");
  });
});

describe("a look back, worked by hand", () => {
  // 100 days at 1.00, down to 0.40 on day 100, up to 0.80 for the rest.
  const days = run([...Array<bigint>(100).fill(UNIT), 4n * UNIT / 10n, ...Array<bigint>(9).fill(8n * UNIT / 10n)]);
  it("gives the end, the worst stretch with both days, whether it came back, and doing nothing beside", () => {
    const all = good(look(days));
    expect(all.doNothing).toEqual(realMoney("USDC", 100n * UNIT));
    expect(all.end).toEqual(realMoney("USDC", 80n * UNIT));
    expect(all.changeBps).toBe(-2_000n);
    expect(all.worst).toEqual({ bps: -6_000n, from: 0n, to: 100n, back: null, days: 109n, beyondUsed: false });
    expect([all.from, all.to, all.known, all.missing, all.disputed, all.oneSource, all.split, all.shorterThanAsked, all.latest])
      .toEqual([0n, 109n, 110n, 0n, 0n, 0n, false, false, null]);
  });
  it("keeps a share in cash that never moves", () => {
    const some = good(look(days, { cashBps: 3_000n }));
    expect(some.end.atoms).toBe(86n * UNIT);
    expect(some.worst!.bps).toBe(-4_200n);
    expect(some.allCoin.end.atoms).toBe(80n * UNIT);
    const all = good(look(days, { cashBps: 10_000n }));
    expect([all.end.atoms, all.changeBps, all.worst]).toEqual([100n * UNIT, 0n, null]);
  });
  it("says when it came back", () => {
    const back = good(look([...days, day(110, UNIT), day(111, 2n * UNIT)]));
    expect(back.worst).toMatchObject({ bps: -6_000n, back: 110n, days: 110n });
    expect(back.changeBps).toBe(10_000n);
  });
  it("rounds losses away from zero and gains towards it", () => {
    const up = good(look(run([...Array<bigint>(99).fill(3n), 4n])));
    expect(up.changeBps).toBe(3_333n);
    const down = good(look(run([...Array<bigint>(99).fill(3n), 2n])));
    expect([down.changeBps, down.worst!.bps]).toEqual([-3_334n, -3_334n]);
    expect(down.end.atoms).toBe(666_666_666n);
    // A fall of a hair is a loss, never nothing.
    const hair = good(look(run([...Array<bigint>(99).fill(10n ** 12n), 10n ** 12n - 1n])));
    expect([hair.changeBps, hair.worst!.bps]).toEqual([-1n, -1n]);
  });
  it("never counts the first day's rounding as a fall", () => {
    expect(good(look(flat(90, 3n), { cashBps: 3_333n, amount: realMoney("USDC", 7n) })).worst).toBeNull();
  });
});

describe("what a look back will not fill in", () => {
  it("skips up to two missing or disputed days and counts them", () => {
    const days = flat(100).filter((d) => d.day !== 50n && d.day !== 51n);
    days[10] = { ...days[10]!, state: "DISPUTED", price: 80n * UNIT };
    days[11] = { ...days[11]!, sources: 1n };
    const out = good(look(days));
    expect([out.known, out.missing, out.disputed, out.oneSource, out.split, out.end.atoms]).toEqual([97n, 2n, 1n, 1n, false, 100n * UNIT]);
    expect(out.worst).toBeNull();
  });
  it("never takes a missing price as anything", () => {
    const days = flat(100);
    days[99] = { ...days[99]!, state: "MISSING", price: 0n };
    const out = good(look(days));
    expect([out.to, out.known, out.missing]).toEqual([98n, 99n, 1n]);
  });
  it("splits the time at a longer hole and uses the longer piece, the newer of two equal ones", () => {
    const older = good(look([...flat(120), ...flat(95, UNIT, 123)]));
    expect([older.from, older.to, older.split, older.missing]).toEqual([0n, 119n, true, 3n]);
    expect(older.latest).toEqual({ day: 217n, changeBps: 0n });
    const even = good(look([...flat(95), ...flat(95, UNIT, 98)]));
    expect([even.from, even.to, even.latest]).toEqual([98n, 192n, null]);
  });
  it("never leaves a worse fall out because of the hole", () => {
    // The newer, shorter piece crashed.
    const later = good(look([...flat(150), ...run([...Array<bigint>(92).fill(UNIT), UNIT / 2n], 160)]));
    expect([later.from, later.to]).toEqual([0n, 149n]);
    expect(later.worst).toMatchObject({ bps: -5_000n, to: 252n, beyondUsed: true });
    expect(later.latest).toEqual({ day: 252n, changeBps: -5_000n });
    // The price halved inside the hole itself.
    const across = good(look([...flat(150), ...flat(95, UNIT / 2n, 160)]));
    expect(across.worst).toMatchObject({ bps: -5_000n, from: 0n, to: 160n, beyondUsed: true });
    expect(across.latest).toEqual({ day: 254n, changeBps: -5_000n });
  });
  it("says what is missing and refuses under the thresholds", () => {
    expect(MIN_LOOK_DAYS).toBe(90n);
    expect(lookBack(look(flat(89)))).toEqual({ ok: false, reason: "TOO_FEW_DAYS", known: 89n, needed: 90n });
    expect(why(look(flat(90)))).toBe("OK");
    expect(why(look([...flat(89), ...flat(89, UNIT, 100)]))).toBe("TOO_FEW_DAYS");
    expect(why(look(flat(400), { span: 30n }))).toBe("TOO_FEW_DAYS");
    expect(why(look([]))).toBe("TOO_FEW_DAYS");
  });
  it("shows the last days asked for, and says when Sync knows fewer", () => {
    const span = good(look(flat(400), { span: 90n }));
    expect([span.from, span.to, span.shorterThanAsked]).toEqual([310n, 399n, false]);
    const short = good(look(flat(100), { span: 365n }));
    expect([short.known, short.shorterThanAsked]).toEqual([100n, true]);
    expect(good(look(flat(400), { lastClosedDay: 401n, span: 100n }))).toMatchObject({ from: 302n, to: 399n, missing: 2n });
  });
  it.each([
    ["a price of nothing", [...flat(99), day(99, 0n)], "BAD_PRICE"],
    ["a price below nothing", [...flat(99), day(99, -UNIT)], "BAD_PRICE"],
    ["a day twice", [...flat(99), day(98, UNIT)], "BAD_DAYS"],
    ["days out of order", [day(5, UNIT), ...flat(5)], "BAD_DAYS"],
    ["a state nobody knows", [...flat(99), day(99, UNIT, { state: "FINE" as never })], "BAD_DAYS"],
  ])("refuses %s", (_name, days, reason) => expect(why(look(days, { lastClosedDay: 99n }))).toBe(reason));
  it("refuses a day that has not closed, a share over all of it and an amount of nothing", () => {
    expect(why(look(flat(100), { lastClosedDay: 98n }))).toBe("BAD_DAYS");
    for (const more of [{ cashBps: 10_001n }, { cashBps: -1n }, { amount: realMoney("USDC", 0n) }, { span: 0n }, { amount: realMoney("USDC", 10n ** 31n) }]) {
      expect(why(look(flat(100), more))).toBe("BAD_INPUT");
    }
  });
});

/** The same figures again, in exact fractions and the plainest way. */
type Q = readonly [bigint, bigint];
const less = (a: Q, b: Q) => a[0] * b[1] < b[0] * a[1];
const bpsOf = ([n, d]: Q) => (n >= 0n ? (n * 10_000n) / d : -((-n * 10_000n + d - 1n) / d));
function reference(days: readonly PriceDay[], amount: bigint, cashBps: bigint) {
  const known = days.filter((d) => d.state === "OK");
  const pieces: PriceDay[][] = [];
  for (const d of known) {
    const last = pieces.at(-1)?.at(-1);
    if (last === undefined || d.day - last.day - 1n > 2n) pieces.push([d]);
    else pieces.at(-1)!.push(d);
  }
  const used = pieces.reduce((best, p) => (p.length >= best.length ? p : best), [] as PriceDay[]);
  const value = (from: PriceDay, at: PriceDay): Q => {
    const put = (amount * (10_000n - cashBps)) / 10_000n;
    return [(amount - put) * from.price + put * at.price, from.price];
  };
  const worstOf = (list: readonly PriceDay[]) => {
    let worst: { fall: Q; from: bigint; to: bigint } | null = null;
    for (let j = 0; j < list.length; j++) {
      let high = 0;
      for (let i = 1; i <= j; i++) if (less(value(list[0]!, list[high]!), value(list[0]!, list[i]!))) high = i;
      const [vn, vd] = value(list[0]!, list[j]!);
      const [hn, hd] = value(list[0]!, list[high]!);
      const fall: Q = [vn * hd - hn * vd, vd * hn];
      if (less(fall, worst?.fall ?? [0n, 1n])) worst = { fall, from: list[high]!.day, to: list[j]!.day };
    }
    return worst;
  };
  const [n, d] = value(used[0]!, used.at(-1)!);
  const inPiece = worstOf(used);
  const inAll = worstOf(known);
  const worst = inAll !== null && (inPiece === null || less(inAll.fall, inPiece.fall)) ? inAll : inPiece;
  return { used: used.length, end: n / d, changeBps: bpsOf([n - amount * d, amount * d]), worst: worst && { bps: bpsOf(worst.fall), from: worst.from, to: worst.to } };
}

const price = fc.oneof(fc.bigInt({ min: 1n, max: 50n }), fc.bigInt({ min: 900_000n, max: 1_100_000n }), fc.bigInt({ min: 1n, max: 10n ** 12n }));
const series = fc.record({
  steps: fc.array(fc.record({
    price,
    // Mostly one day on; now and then a hole, short or long.
    skip: fc.oneof({ weight: 300, arbitrary: fc.constant(1) }, { weight: 8, arbitrary: fc.constantFrom(2, 3) }, { weight: 1, arbitrary: fc.constantFrom(4, 9) }),
    disputed: fc.oneof({ weight: 60, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
  }), { minLength: 95, maxLength: 140 }),
  amount: fc.bigInt({ min: 1n, max: 10n ** 16n }),
  cashBps: fc.oneof(fc.constantFrom(0n, 3_000n, 10_000n), fc.bigInt({ min: 0n, max: 10_000n })),
}).map(({ steps, amount, cashBps }) => {
  let at = 20_000;
  const days = steps.map((s) => day((at += s.skip), s.price, s.disputed ? { state: "DISPUTED" } : {}));
  return { days, amount, cashBps };
});

describe("held against a second implementation", () => {
  it("agrees over thousands of made-up series", () => {
    let compared = 0;
    let split = 0;
    fc.assert(fc.property(series, ({ days, amount, cashBps }) => {
      const out = lookBack(look(days, { amount: realMoney("USDC", amount), cashBps }));
      const want = reference(days, amount, cashBps);
      if (!out.ok) {
        expect(out.reason).toBe("TOO_FEW_DAYS");
        expect(BigInt(want.used)).toBeLessThan(90n);
        return;
      }
      compared++;
      if (out.split) split++;
      expect([out.known, out.end.atoms, out.changeBps]).toEqual([BigInt(want.used), want.end, want.changeBps]);
      expect(out.worst && { bps: out.worst.bps, from: out.worst.from, to: out.worst.to }).toEqual(want.worst);
    }), { numRuns: 3_000, seed: 20261226 });
    expect(compared).toBeGreaterThan(2_000);
    expect(split).toBeGreaterThan(100);
  }, 60_000);
});

describe("properties", () => {
  const whole = fc.record({
    prices: fc.array(fc.bigInt({ min: 1n, max: 10n ** 9n }), { minLength: 90, maxLength: 120 }),
    cashBps: fc.bigInt({ min: 0n, max: 10_000n }), more: fc.bigInt({ min: 0n, max: 10_000n }),
  });
  it("more cash never means a deeper fall or a greater loss", () => fc.assert(fc.property(whole, ({ prices, cashBps, more }) => {
    const [low, high] = cashBps < more ? [cashBps, more] : [more, cashBps];
    const a = good(look(run(prices), { cashBps: low }));
    const b = good(look(run(prices), { cashBps: high }));
    expect(-(b.worst?.bps ?? 0n)).toBeLessThanOrEqual(-(a.worst?.bps ?? 0n));
    if (a.changeBps < 0n) expect(b.changeBps).toBeGreaterThanOrEqual(a.changeBps);
  }), { numRuns: 1_000 }));
  it("never shows a loss of more than everything, nor a gain over what the price did", () => fc.assert(fc.property(whole, ({ prices, cashBps }) => {
    const out = good(look(run(prices), { cashBps }));
    expect(out.changeBps).toBeGreaterThanOrEqual(-10_000n);
    expect(out.worst?.bps ?? 0n).toBeGreaterThanOrEqual(-10_000n);
    // Never more than the exact value.
    const put = (100n * UNIT * (10_000n - cashBps)) / 10_000n;
    expect(out.end.atoms * prices[0]!).toBeLessThanOrEqual((100n * UNIT - put) * prices[0]! + put * prices.at(-1)!);
  }), { numRuns: 1_000 }));
  it("scaling every price changes nothing, and a later day never betters the worst fall", () => fc.assert(fc.property(whole, fc.bigInt({ min: 2n, max: 1_000n }), ({ prices, cashBps }, by) => {
    const a = good(look(run(prices), { cashBps }));
    expect(good(look(run(prices.map((p) => p * by)), { cashBps }))).toEqual(a);
    const longer = good(look(run([...prices, prices[0]!]), { cashBps }));
    expect(longer.worst?.bps ?? 0n).toBeLessThanOrEqual(a.worst?.bps ?? 0n);
  }), { numRuns: 500 }));
});

describe("whole numbers only", () => {
  it("has no float anywhere", () => {
    const source = readFileSync(new URL("../src/history.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "").replace(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');
    expect(source).toContain("bigint");
    expect(source).not.toMatch(/\bMath\b|\bNumber\b|parseFloat|parseInt|toFixed|\bnumber\b|\b\d+\.\d+|\b\d+e-?\d+\b/);
  });
});
