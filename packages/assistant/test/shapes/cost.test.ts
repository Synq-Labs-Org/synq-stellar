import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_MODELS, book, firstPassedLimit, isNearLimit, MONEY_LIMITS, priceOf, PRICES, PRICES_GOOD_FOR_DAYS, PRICES_READ_ON, pricesAreOld, reservationFor,
  uncertainCost, HAIKU_LONG_PRICE, HAIKU_PRICE_PROMPT_TOKENS, heldFor, largestRequest, ROLES, tokensForBytes, worstCost, type MoneyScope, type PricedModel, type Usage,
} from "../../src/shapes/index.ts";

const u = (part: Partial<Usage>): Usage => ({ input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, ...part });
const sum = (model: PricedModel, ...requests: Partial<Usage>[]) => requests.reduce((total, r) => total + priceOf(model, u(r)), 0n);
const FIXED = 5_800;
const read = { cacheRead: FIXED };

/** The kinds of COST.md section 2, with the fixed part already cached. */
const A = [{ ...read, cacheWrite5m: 4_000, output: 350 }];
const B = [{ ...read, cacheWrite5m: 4_000, output: 250 }, { cacheRead: FIXED + 4_000, cacheWrite5m: 1_850, output: 600 }];
const D = [
  { ...read, cacheWrite5m: 4_500, output: 300 }, { cacheRead: FIXED + 4_500, cacheWrite5m: 1_900, output: 300 },
  { cacheRead: FIXED + 6_400, cacheWrite5m: 1_500, output: 900 },
];
const E = [
  { ...read, cacheWrite5m: 4_500, output: 400 }, { cacheRead: FIXED + 4_500, cacheWrite5m: 3_400, output: 400 },
  { cacheRead: FIXED + 7_900, cacheWrite5m: 3_400, output: 300 }, { cacheRead: FIXED + 11_300, cacheWrite5m: 1_800, output: 1_200 },
];
const C = [{ cacheRead: 3_000, cacheWrite5m: 4_000, output: 1_300 }];
const CRITIC = [{ cacheRead: 2_500, cacheWrite5m: 3_500, output: 900 }];
const uncached = (kind: Partial<Usage>[]) => kind.map((r) => u({ cacheWrite1h: 0, input: (r.cacheRead ?? 0) + (r.cacheWrite5m ?? 0) + (r.input ?? 0), output: r.output ?? 0 }));
const cold = (kind: Partial<Usage>[]) => kind.map((r, i) => (i === 0 ? { ...r, cacheRead: 0, cacheWrite1h: FIXED } : r));
/** To four places of a dollar, as the table is written. */
const usd4 = (nano: bigint) => Number((nano + 50_000n) / 100_000n) / 10_000;

describe("the sums of COST.md", () => {
  it.each([
    ["A", A, 0.0141, 0.0367, 0.0231, 0.0282, 0.0007], ["B", B, 0.0247, 0.0473, 0.0514, 0.0494, 0.0013],
    ["D", D, 0.0376, 0.0602, 0.0874, 0.0752, 0.002], ["E", E, 0.0604, 0.0831, 0.143, 0.1209, 0.0033],
  ])("kind %s", (_name, kind, sonnet, coldCost, noCache, opus, haiku) => {
    expect(usd4(sum("claude-sonnet-5-6", ...kind))).toBe(sonnet);
    expect(usd4(sum("claude-sonnet-5-6", ...cold(kind)))).toBe(coldCost);
    expect(usd4(sum("claude-sonnet-5-6", ...uncached(kind)))).toBe(noCache);
    expect(usd4(sum("claude-opus-5-6", ...kind))).toBe(opus);
    expect(usd4(sum("claude-haiku-5-5", ...kind))).toBe(haiku);
  });
  it("wishes and critic, written to cache like the rest", () => {
    expect([usd4(sum("claude-sonnet-5-6", ...C)), usd4(sum("claude-opus-5-6", ...C)), usd4(sum("claude-haiku-5-5", ...C))]).toEqual([0.0233, 0.0466, 0.0012]);
    expect([usd4(sum("claude-sonnet-5-6", ...CRITIC)), usd4(sum("claude-opus-5-6", ...CRITIC)), usd4(sum("claude-haiku-5-5", ...CRITIC))]).toEqual([0.018, 0.036, 0.0009]);
    expect(sum("claude-sonnet-5-6", ...B)).toBe(24_685_000n);
  });
  it("the monthly mix, the test runs and the reservations", () => {
    const mix = (sum("claude-sonnet-5-6", ...A) * 25n + sum("claude-sonnet-5-6", ...B) * 45n + sum("claude-haiku-5-5", ...C) * 15n
      + (sum("claude-sonnet-5-6", ...D) + sum("claude-sonnet-5-6", ...CRITIC)) * 12n + (sum("claude-sonnet-5-6", ...E) + sum("claude-sonnet-5-6", ...CRITIC)) * 3n) / 100n;
    expect(usd4(mix)).toBe(0.0238);
    expect([mix * 200n, mix * 600n, mix * 60_000n, mix * 200_000n].map((x) => Number(x / 10_000_000n) / 100)).toEqual([4.76, 14.29, 1429.68, 4765.61]);
    expect(Number(MONEY_LIMITS.GROUP_DAY / mix)).toBe(41);
    expect(Number(MONEY_LIMITS.ALL_MONTH / mix)).toBe(839);
    expect(540 * 0.0247 + 240 * 0.0012 + 120 * 0.018 + 360 * 0.02).toBeCloseTo(22.986, 3);
    expect(reservationFor("TALK")).toBe(BigInt(ROLES.TALK.inputTokens) * ROLES.TALK.reservedInput + BigInt(ROLES.TALK.outputTokens) * PRICES[ROLES.TALK.model].output);
    expect(reservationFor("CRITIC")).toBe(BigInt(ROLES.CRITIC.inputTokens) * ROLES.CRITIC.reservedInput + BigInt(ROLES.CRITIC.outputTokens) * PRICES[ROLES.CRITIC.model].output);
    expect(reservationFor("UNDERSTAND")).toBe(BigInt(ROLES.UNDERSTAND.inputTokens) * ROLES.UNDERSTAND.reservedInput + BigInt(ROLES.UNDERSTAND.outputTokens) * PRICES[ROLES.UNDERSTAND.model].output);
  });
});

describe("the booking rule", () => {
  it("releases what was not sent, settles what was counted, books the rest at what it could have cost", () => {
    const talk = ROLES.TALK;
    const talkPrice = PRICES[talk.model];
    expect(book("TALK", { kind: "NOTHING_SENT" })).toEqual({ state: "RELEASED", spent: 0n });
    expect(book("TALK", { kind: "COUNTED", usage: u({ output: 1 }) })).toEqual({ state: "SETTLED", spent: talkPrice.output });
    expect(book("TALK", { kind: "NO_COUNTS", sentBytes: 10_000 })).toEqual({
      state: "UNCERTAIN",
      spent: BigInt(tokensForBytes(10_000)) * talkPrice.cacheWrite1h + BigInt(talk.outputTokens) * talkPrice.output,
    });
    expect(uncertainCost("TALK", 10_000)).toBeLessThan(reservationFor("TALK"));
    // Unusual text: the true size may cost more than the reservation, and is then booked as such.
    expect(uncertainCost("TALK", 100_000)).toBeGreaterThan(reservationFor("TALK"));
    expect(uncertainCost("TALK", 100_001)).toBe(
      BigInt(tokensForBytes(100_001)) * HAIKU_LONG_PRICE.cacheWrite1h + BigInt(talk.outputTokens) * HAIKU_LONG_PRICE.output,
    );
    for (const sentBytes of [-1, 0.5, NaN, Infinity]) expect(() => uncertainCost("TALK", sentBytes)).toThrow();
  });
  it("books Haiku requests above 100,000 prompt tokens at the higher price without throwing", () => {
    const normal = PRICES["claude-haiku-5-5"];
    expect(priceOf("claude-haiku-5-5", u({ input: HAIKU_PRICE_PROMPT_TOKENS, output: 10 })))
      .toBe(BigInt(HAIKU_PRICE_PROMPT_TOKENS) * normal.input + 10n * normal.output);
    expect(priceOf("claude-haiku-5-5", u({ input: HAIKU_PRICE_PROMPT_TOKENS + 1, output: 10 })))
      .toBe(BigInt(HAIKU_PRICE_PROMPT_TOKENS + 1) * HAIKU_LONG_PRICE.input + 10n * HAIKU_LONG_PRICE.output);
    // Split across input and cache fields: the whole prompt count picks the tier.
    expect(priceOf("claude-haiku-5-5", u({ input: 50_000, cacheWrite5m: 30_000, cacheWrite1h: 20_000, cacheRead: 1, output: 5 })))
      .toBe(50_000n * HAIKU_LONG_PRICE.input + 30_000n * HAIKU_LONG_PRICE.cacheWrite5m + 20_000n * HAIKU_LONG_PRICE.cacheWrite1h + 1n * HAIKU_LONG_PRICE.cacheRead + 5n * HAIKU_LONG_PRICE.output);
  });
  it("refuses counts that cannot be true and models without a price", () => {
    for (const bad of [{ input: -1 }, { input: 0.5 }, { input: NaN }, { input: "5" }, { output: 2e9 }]) {
      expect(() => priceOf("claude-sonnet-5-6", { ...u({}), ...bad } as Usage)).toThrow();
    }
    expect(() => priceOf("claude-sonnet-5-6", { ...u({}), extra: 1 } as Usage)).toThrow();
    expect(() => priceOf("toString" as PricedModel, u({}))).toThrow();
    expect(new Set(ALLOWED_MODELS)).toEqual(new Set(["claude-haiku-5-5"]));
  });
  it("never goes down when a count goes up", () => {
    const count = fc.integer({ min: 0, max: 30_000 });
    const usage = fc.record({ input: count, cacheWrite5m: count, cacheWrite1h: count, cacheRead: count, output: count });
    fc.assert(fc.property(usage, usage, fc.constantFrom(...(Object.keys(PRICES) as PricedModel[]).slice(0, 2)), (a, b, model) => {
      const both = u({ input: a.input + b.input, cacheWrite5m: a.cacheWrite5m + b.cacheWrite5m, cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output });
      expect(priceOf(model, both)).toBe(priceOf(model, a) + priceOf(model, b));
    }));
  });
  it("stops at the first limit that would be passed, and refuses a sum it was not given", () => {
    const scopes: MoneyScope[] = ["QUESTION", "PERSON_DAY", "ALL_DAY"];
    const held = { QUESTION: 0n, PERSON_DAY: 400_000_000n, ALL_DAY: 0n };
    expect(firstPassedLimit(held, scopes, 100_000_000n)).toBeNull();
    expect(firstPassedLimit(held, scopes, 100_000_001n)).toBe("PERSON_DAY");
    expect(firstPassedLimit({ QUESTION: 0n }, scopes, 1n)).toBe("PERSON_DAY");
    expect(firstPassedLimit(held, scopes, -1n)).toBe("QUESTION");
    expect(isNearLimit(800_000_000n, "GROUP_DAY")).toBe(true);
    expect(isNearLimit(799_999_999n, "GROUP_DAY")).toBe(false);
    expect(MONEY_LIMITS.NEW_ACCOUNTS_DAY * 10n).toBe(MONEY_LIMITS.ALL_DAY);
  });
  it("says when the prices are old, from the time it is given", () => {
    const read = Date.parse(PRICES_READ_ON);
    const day = 86_400_000;
    expect(pricesAreOld(read)).toBe(false);
    expect(pricesAreOld(read + PRICES_GOOD_FOR_DAYS * day)).toBe(false);
    expect(pricesAreOld(read + PRICES_GOOD_FOR_DAYS * day + 1)).toBe(true);
    expect(pricesAreOld(NaN)).toBe(true);
  });
});

describe("what is booked is never above what was held", () => {
  const request = fc.integer({ min: 0, max: 200_000 }).chain((sent) => fc.record({ sent: fc.constant(sent), standing: fc.integer({ min: 0, max: sent }) }));
  it.each(["TALK", "UNDERSTAND"] as const)("for any counts a request of these bytes can bring back: %s", (role) => {
    fc.assert(fc.property(request.chain(({ sent, standing }) => {
      // No token is smaller than a byte, and we only write to the five-minute cache.
      return fc.integer({ min: 0, max: sent }).chain((cacheWrite5m) => fc.record({
        sent: fc.constant(sent), standing: fc.constant(standing), usage: fc.record({
          cacheWrite1h: fc.constant(0), cacheWrite5m: fc.constant(cacheWrite5m), input: fc.integer({ min: 0, max: sent - cacheWrite5m }),
          cacheRead: fc.constant(0), output: fc.integer({ min: 0, max: ROLES[role].outputTokens }),
        }),
      }));
    }), ({ sent, standing, usage }) => {
      const held = heldFor(role, sent, standing);
      expect(book(role, { kind: "COUNTED", usage }).spent <= held).toBe(true);
      expect(book(role, { kind: "NO_COUNTS", sentBytes: sent }).spent <= held).toBe(true);
    }), { numRuns: 2_000 });
  });
  it("prices standing bytes at the five-minute cache rate in worstCost, and switches above 100,000 bytes", () => {
    const p = PRICES[ROLES.TALK.model];
    expect(worstCost("TALK", 20_000, 15_000)).toBe(20_000n * p.cacheWrite5m + BigInt(ROLES.TALK.outputTokens) * p.output);
    expect(worstCost("TALK", 100_000, 15_000)).toBe(100_000n * p.cacheWrite5m + BigInt(ROLES.TALK.outputTokens) * p.output);
    expect(worstCost("TALK", 100_001, 15_000)).toBe(100_001n * HAIKU_LONG_PRICE.cacheWrite5m + BigInt(ROLES.TALK.outputTokens) * HAIKU_LONG_PRICE.output);
  });
  it("fits the longest request a question has room for, and not one byte more", () => {
    const floor = reservationFor("TALK");
    for (const spent of [0n, MONEY_LIMITS.QUESTION / 4n, 150_000_000n, MONEY_LIMITS.QUESTION - floor]) {
      const bytes = largestRequest("TALK", 15_000, spent);
      expect(bytes).toBeGreaterThanOrEqual(15_000);
      expect(spent + heldFor("TALK", bytes, 15_000) <= MONEY_LIMITS.QUESTION).toBe(true);
      expect(spent + heldFor("TALK", bytes + 1, 15_000) > MONEY_LIMITS.QUESTION).toBe(true);
    }
    // In the jump between 100,000 (cheap tier) and 100,001 (long tier), 100,000 is the exact ceiling.
    expect(largestRequest("TALK", 15_000, 150_000_000n)).toBe(HAIKU_PRICE_PROMPT_TOKENS);
    // Just past the reservationFor floor: nothing fits.
    expect(largestRequest("TALK", 15_000, MONEY_LIMITS.QUESTION - floor + 1n)).toBe(-1);
  });
  it("always agrees with heldFor across arbitrary roles, sizes and spent amounts", () => {
    fc.assert(fc.property(
      fc.constantFrom("TALK" as const, "CRITIC" as const, "UNDERSTAND" as const),
      fc.integer({ min: 0, max: 100_000 }),
      fc.bigInt({ min: 0n, max: MONEY_LIMITS.QUESTION + 50_000_000n }),
      (role, standing, spent) => {
        const limit = largestRequest(role, standing, spent);
        if (limit < standing) {
          expect(spent + heldFor(role, standing, standing) > MONEY_LIMITS.QUESTION).toBe(true);
          return;
        }
        expect(spent + heldFor(role, limit, standing) <= MONEY_LIMITS.QUESTION).toBe(true);
        expect(spent + heldFor(role, limit + 1, standing) > MONEY_LIMITS.QUESTION).toBe(true);
      },
    ), { numRuns: 2_000 });
  });
});
