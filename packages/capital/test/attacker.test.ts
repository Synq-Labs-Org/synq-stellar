/**
 * An attacker who knows the true XLM price while the feeds say something else. Its only price-dependent move is a priced
 * deposit; it leaves in kind, at once, which needs no price. Gains are measured in USDC at the true price.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  Refused, USDC, XLM, deposit, depositRatio, holdings, priceBand, redeemInKind, sharesOf, walletOf,
  type Asset, type Cap, type World,
} from "../src/index.ts";
import { HASH, NOW, UNIT, feeds, mixedTerms, terms, world } from "./world.ts";

const E7 = 10_000_000n;
let op = 0;
const base = (member: string) => ({
  payer: member, member, allowPriced: true, minShares: 1n, mandateHash: HASH, deadline: NOW + 10n ** 9n, opId: `a${++op}`,
});
const wealth = (w: World, who: string, t: bigint) => walletOf(w, who)[USDC] * E7 + walletOf(w, who)[XLM] * t;
const start = (usdc: bigint, xlm: bigint, caps?: { op: Cap; member: Cap; period: Cap; lifeBps: bigint }) => {
  const t = terms("MIXED", { members: ["alice", "eve", "mallory"], mixed: mixedTerms(caps ? { caps } : {}) });
  let w = world("MIXED", { terms: t });
  const rich = 10n ** 9n * UNIT;
  w.wallets = new Map(["alice", "eve", "mallory"].map((m) => [m, [rich, rich]]));
  w = depositRatio(w, { ...base("alice"), maxIn: [usdc, xlm] }).world;
  return w;
};

/** One priced entry and the immediate proportional exit. Returns the gain in USDC atoms * 1e7, or null if refused. */
function roundTrip(w0: World, asset: Asset, amount: bigint, t: bigint): { gain: bigint; value: bigint } | null {
  try {
    let w = deposit(w0, { ...base("eve"), asset, amount }).world;
    const value = w.vault.priced[0]!.value;
    w = redeemInKind(w, "eve", sharesOf(w.vault, "eve"), [0n, 0n], [], `x${++op}`).world;
    return { gain: wealth(w, "eve", t) - wealth(w0, "eve", t), value };
  } catch (e) {
    if (e instanceof Refused) return null;
    throw e;
  }
}

describe("priced entry then proportional exit", () => {
  it("never pays while the true price is inside the band, and outside it no more than the excess", () => {
    let inside = 0n, worstInside: bigint | null = null, tried = 0;
    let worstOutside = 0;
    fc.assert(fc.property(fc.record({
      r: fc.bigInt(500_000n, 10_000_000n), gap: fc.bigInt(-200n, 200n), move: fc.bigInt(-1_500n, 1_500n),
      ageR: fc.bigInt(0n, 600n), ageC: fc.bigInt(0n, 14_400n),
      usdc: fc.bigInt(100n * UNIT, 10_000n * UNIT), xlm: fc.bigInt(UNIT, 100_000n * UNIT),
      asset: fc.constantFrom<Asset>(0, 1), part: fc.bigInt(100n, 1_100n),
    }), (s) => {
      const c = (s.r * (10_000n + s.gap)) / 10_000n;
      const t = (s.r * (10_000n + s.move)) / 10_000n;
      const w = start(s.usdc, s.xlm);
      w.feeds = feeds(s.r, c, NOW, s.ageR, s.ageC);
      // Up to a little over the 10% cap of what the group holds, at the first source's rate.
      const size = ((s.usdc + (s.xlm * s.r) / E7) * s.part) / 10_000n;
      const got = roundTrip(w, s.asset, s.asset === USDC ? size : (size * E7) / s.r, t);
      if (!got) return;
      tried++;
      const band = priceBand(w.feeds, w.vault.terms.mixed!, NOW);
      const low = t * band.lo.den < band.lo.num * E7, high = t * band.hi.den > band.hi.num * E7;
      if (!low && !high) {
        inside++;
        if (worstInside === null || got.gain > worstInside) worstInside = got.gain;
        expect(got.gain <= 0n).toBe(true);
      } else {
        const excess = high
          ? Number(t * band.hi.den) / Number(band.hi.num * E7) - 1
          : Number(band.lo.num * E7) / Number(t * band.lo.den) - 1;
        const rate = Number(got.gain) / 1e7 / Number(got.value);
        worstOutside = Math.max(worstOutside, rate);
        expect(rate).toBeLessThanOrEqual(excess + 1e-6);
      }
    }), { numRuns: 4_000, seed: 11 });
    console.log(`round trips ${tried}, inside the band ${inside}, largest gain inside ${String(worstInside)} (USDC atoms*1e7), ` +
      `largest outside ${(worstOutside * 1e4).toFixed(0)} bps of the value entered`);
  }, 120_000);

  it("the largest excess seen in 90 days of XLM moves, against equal sides of 1,000 USDC", () => {
    // Both sources say 0.25 while XLM is really 2% (the haircut) plus 4.68% higher.
    const w = start(1_000n * UNIT, 4_000n * UNIT);
    const t = (2_500_000n * 10_200n * 10_468n) / 100_000_000n;
    const amount = 200n * UNIT;
    const got = roundTrip(w, USDC, amount, t)!;
    console.log(`200 USDC into 1,000 + 4,000 XLM gains ${Number(got.gain) / 1e14} USDC`);
    expect(Number(got.gain) / 1e14).toBeLessThan(200 * 0.0468);
    expect(got.gain > 0n).toBe(true);
  });
});

describe("a price that is simply wrong", () => {
  it("cannot cost the members already in more than the life cap, by any mix of splitting, members, days and inflation", () => {
    const cap = (bps: bigint) => ({ bps, amount: 10n ** 9n * UNIT });
    const caps = { op: cap(200n), member: cap(300n), period: cap(500n), lifeBps: 1_000n };
    let worstDay = 0, worst = 0;
    fc.assert(fc.property(fc.record({
      // The oracle may be out by up to 100x either way.
      factor: fc.constantFrom(1n, 10n, 50n, 80n, 120n, 200n, 1_000n, 10_000n),
      steps: fc.array(fc.record({
        who: fc.constantFrom("eve", "mallory"), kind: fc.constantFrom("priced", "priced", "priced", "ratio", "exit", "day"),
        asset: fc.constantFrom<Asset>(0, 1), part: fc.bigInt(1n, 10_000n),
      }), { minLength: 5, maxLength: 40, size: "max" }),
    }), ({ factor, steps }) => {
      let w = start(1_000n * UNIT, 4_000n * UNIT, caps);
      const t = (2_500_000n * factor) / 100n;
      // Alice, who does nothing: what one of her shares is worth at the true price.
      const perShare = (x: World) =>
        Number(holdings(x.vault, USDC) * E7 + holdings(x.vault, XLM) * t) / Number(x.vault.totalShares);
      const before = perShare(w);
      let dayStart = before;
      for (const s of steps) {
        const nav = holdings(w.vault, USDC) + holdings(w.vault, XLM) / 4n;
        try {
          if (s.kind === "priced") {
            const size = (nav * s.part) / 200_000n;
            w = deposit(w, { ...base(s.who), asset: s.asset, amount: s.asset === USDC ? size : size * 4n }).world;
          } else if (s.kind === "ratio") {
            w = depositRatio(w, { ...base(s.who), maxIn: [(nav * s.part) / 100n, (nav * s.part) / 10n] }).world;
          } else if (s.kind === "day") {
            w = { ...w, now: w.now + 86_400n, feeds: feeds(2_500_000n, 2_500_000n, w.now + 86_400n) };
            dayStart = perShare(w);
          } else {
            w = redeemInKind(w, s.who, sharesOf(w.vault, s.who), [0n, 0n], [], `x${++op}`).world;
          }
        } catch (e) { if (!(e instanceof Refused)) throw e; }
        worstDay = Math.max(worstDay, 1 - perShare(w) / dayStart);
        worst = Math.max(worst, 1 - perShare(w) / before);
        expect(1 - perShare(w) / dayStart).toBeLessThanOrEqual(0.05 + 1e-9);
        expect(1 - perShare(w) / before).toBeLessThanOrEqual(0.1 + 1e-9);
      }
    }), { numRuns: 1_500, seed: 13 });
    console.log(`largest loss to a standing member with a wrong oracle: ${(worstDay * 1e4).toFixed(1)} bps in a day ` +
      `(cap 500), ${(worst * 1e4).toFixed(1)} bps in all (life cap 1000)`);
    expect(worstDay).toBeGreaterThan(0.03);
    expect(worst).toBeGreaterThan(0.05);
  }, 120_000);
});
