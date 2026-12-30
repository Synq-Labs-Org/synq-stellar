import { describe, expect, it } from "vitest";
import { formatAtoms } from "@sync-stellar/domain";
import {
  LOSS_NO_FEES,
  LOSS_REASONS,
  parsePriceMove,
  poolLoss,
  type PoolLossInput,
} from "../src/index.ts";

/**
 * A second exact implementation written another way: pure binary search over exact integer inequalities, with no
 * division and no Newton square root. `p` is the greatest integer with p^2 * d <= 4 * y^2 * n; `k` is the least
 * integer with (k - y) * d >= y * n.
 */
function poolLossByBinarySearch(y: bigint, n: bigint, d: bigint) {
  const start = 2n * y;
  const targetK = y * n;
  // Find smallest q >= 0 such that q * d >= y * n.
  let loQ = 0n;
  let hiQ = 1n;
  while (hiQ * d < targetK) hiQ <<= 1n;
  while (loQ < hiQ) {
    const mid = (loQ + hiQ) >> 1n;
    if (mid * d >= targetK) hiQ = mid;
    else loQ = mid + 1n;
  }
  const justKept = y + loQ;

  const targetP = 4n * y * y * n;
  // Find largest p >= 0 such that p * p * d <= 4 * y * y * n.
  let loP = 0n;
  let hiP = 1n;
  while (hiP * hiP * d <= targetP) hiP <<= 1n;
  while (loP + 1n < hiP) {
    const mid = (loP + hiP) >> 1n;
    if (mid * mid * d <= targetP) loP = mid;
    else hiP = mid;
  }
  const inPool = loP;

  return {
    putIn: start,
    justKept,
    inPool,
    worseThanKeeping: justKept > inPool ? justKept - inPool : 0n,
    belowStart: start > inPool ? start - inPool : 0n,
  };
}

/** Deterministic PRNG (xorshift64*) so 20,000 random cases are reproducible. */
function makeRng(seed: bigint) {
  let x = seed;
  return (): bigint => {
    x ^= x >> 12n;
    x ^= (x << 25n) & 0xffff_ffff_ffff_ffffn;
    x ^= x >> 27n;
    return ((x * 0x2545_f491_4f6c_dd1dn) & 0xffff_ffff_ffff_ffffn) >> 1n;
  };
}

const base = (over: Partial<PoolLossInput> = {}): PoolLossInput => ({
  kind: "CONSTANT_PRODUCT",
  coinCount: 2,
  knownCoins: true,
  offMarketBps: 0n,
  quoteAtoms: 1_000_000_000n, // 100 USDC at 7 decimals
  move: { num: 1n, den: 2n },
  ...over,
});

describe("two-coin constant pool loss sum", () => {
  it.each([
    ["nine tenths", { num: 9n, den: 10n }, "189.7366596", "190", "0.2633404", "10.2633404"],
    ["three quarters", { num: 3n, den: 4n }, "173.2050807", "175", "1.7949193", "26.7949193"],
    ["half", { num: 1n, den: 2n }, "141.4213562", "150", "8.5786438", "58.5786438"],
    ["a fifth", { num: 1n, den: 5n }, "89.442719", "120", "30.557281", "110.557281"],
    ["nothing", { num: 0n, den: 1n }, "0", "100", "100", "200"],
    ["double", { num: 2n, den: 1n }, "282.8427124", "300", "17.1572876", "0"],
  ])("matches the table in 6_PROTOCOLS.md part 4 to the last digit for %s", (_name, move, inPool, justKept, worse, below) => {
    const out = poolLoss(base({ move }));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(formatAtoms(out.putIn, 7)).toBe("200");
    expect(formatAtoms(out.inPool, 7)).toBe(inPool);
    expect(formatAtoms(out.justKept, 7)).toBe(justKept);
    expect(formatAtoms(out.worseThanKeeping, 7)).toBe(worse);
    expect(formatAtoms(out.belowStart, 7)).toBe(below);
    expect(out.noFees).toBe(LOSS_NO_FEES);
    expect(out.toZero).toBe("If XLM went to nothing, all of it would be gone, the USDC too.");
  });

  it("handles 20% down and 20% up in words and numbers", () => {
    const down = parsePriceMove("20% down");
    expect(down).toEqual({ ok: true, move: { num: 80n, den: 100n }, label: "20% down" });
    const up = parsePriceMove("20% up");
    expect(up).toEqual({ ok: true, move: { num: 120n, den: 100n }, label: "20% up" });
    expect(parsePriceMove("halves")).toEqual({ ok: true, move: { num: 1n, den: 2n }, label: "halves" });
    expect(parsePriceMove("three quarters")).toEqual({ ok: true, move: { num: 3n, den: 4n }, label: "three quarters" });
    expect(parsePriceMove("nine tenths")).toEqual({ ok: true, move: { num: 9n, den: 10n }, label: "nine tenths" });
    expect(parsePriceMove("a fifth")).toEqual({ ok: true, move: { num: 1n, den: 5n }, label: "a fifth" });
    expect(parsePriceMove("doubles")).toEqual({ ok: true, move: { num: 2n, den: 1n }, label: "doubles" });
    expect(parsePriceMove("nothing")).toEqual({ ok: true, move: { num: 0n, den: 1n }, label: "nothing" });
    expect(parsePriceMove("-20%")).toEqual({ ok: true, move: { num: 80n, den: 100n }, label: "20% down" });
    expect(parsePriceMove("+20%")).toEqual({ ok: true, move: { num: 120n, den: 100n }, label: "20% up" });
    expect(parsePriceMove("-150%")).toEqual({ ok: false, reason: "BAD_MOVE" });
    expect(parsePriceMove("150% down")).toEqual({ ok: false, reason: "BAD_MOVE" });
    expect(parsePriceMove("100% down")).toEqual({ ok: true, move: { num: 0n, den: 100n }, label: "nothing" });
    expect(parsePriceMove("nonsense")).toEqual({ ok: false, reason: "BAD_MOVE" });
    expect(parsePriceMove("20%")).toEqual({ ok: false, reason: "BAD_MOVE" });

    if (down.ok) {
      const out = poolLoss(base({ move: down.move }));
      expect(out.ok).toBe(true);
      if (out.ok) expect(out).toMatchObject(poolLossByBinarySearch(1_000_000_000n, 80n, 100n));
    }
    if (up.ok) {
      const out = poolLoss(base({ move: up.move }));
      expect(out.ok).toBe(true);
      if (out.ok) expect(out).toMatchObject(poolLossByBinarySearch(1_000_000_000n, 120n, 100n));
    }
  });

  it("handles 1 atom and 2^63 atoms without overflow or negative results", () => {
    for (const y of [1n, 2n ** 63n]) {
      for (const move of [{ num: 0n, den: 1n }, { num: 1n, den: 2n }, { num: 9n, den: 10n }, { num: 2n, den: 1n }, { num: 1n, den: 3n }]) {
        const out = poolLoss(base({ quoteAtoms: y, move }));
        expect(out.ok).toBe(true);
        if (!out.ok) continue;
        expect(out.putIn).toBeGreaterThan(0n);
        expect(out.inPool).toBeGreaterThanOrEqual(0n);
        expect(out.justKept).toBeGreaterThanOrEqual(0n);
        expect(out.worseThanKeeping).toBeGreaterThanOrEqual(0n);
        expect(out.belowStart).toBeGreaterThanOrEqual(0n);
        expect(out).toMatchObject(poolLossByBinarySearch(y, move.num, move.den));
      }
    }
  });

  it("agrees with an independent exact binary-search implementation on 20,000 random cases", () => {
    const next = makeRng(0x51a7_92e3_c0de_1234n);
    for (let i = 0; i < 20_000; i++) {
      // Mix small, medium and huge y up to 2^63.
      const shift = i % 3 === 0 ? 12n : i % 3 === 1 ? 35n : 63n;
      const y = (next() % (1n << shift)) + 1n;
      const n = i % 50 === 0 ? 0n : (next() % 100_000n);
      const d = (next() % 100_000n) + 1n;
      const out = poolLoss(base({ quoteAtoms: y, move: { num: n, den: d } }));
      expect(out.ok).toBe(true);
      if (!out.ok) continue;
      const ref = poolLossByBinarySearch(y, n, d);
      expect(out.putIn).toBe(ref.putIn);
      expect(out.justKept).toBe(ref.justKept);
      expect(out.inPool).toBe(ref.inPool);
      expect(out.worseThanKeeping).toBe(ref.worseThanKeeping);
      expect(out.belowStart).toBe(ref.belowStart);
    }
  });

  it.each([
    ["three coins", { coinCount: 3 }, "THREE_COINS"],
    ["one coin", { coinCount: 1 }, "THREE_COINS"],
    ["stable pool", { kind: "STABLE" as const }, "STABLE_POOL"],
    ["concentrated pool", { kind: "CONCENTRATED" as const }, "CONCENTRATED_POOL"],
    ["unknown coin", { knownCoins: false }, "UNKNOWN_COIN"],
    ["more than 2% above market", { offMarketBps: 201n }, "OFF_MARKET"],
    ["more than 2% below market", { offMarketBps: -201n }, "OFF_MARKET"],
    ["unknown distance from market", { offMarketBps: null }, "MARKET_DISTANCE_UNKNOWN"],
    ["zero amount", { quoteAtoms: 0n }, "BAD_AMOUNT"],
    ["negative amount", { quoteAtoms: -5n }, "BAD_AMOUNT"],
    ["negative price move", { move: { num: -1n, den: 2n } }, "BAD_MOVE"],
    ["zero denominator", { move: { num: 1n, den: 0n } }, "BAD_MOVE"],
  ])("refuses %s with a reason", (_name, over, reason) => {
    const out = poolLoss(base(over));
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.reason).toBe(reason);
      expect(out.say).toBe(LOSS_REASONS[reason as keyof typeof LOSS_REASONS]);
    }
  });

  it("accepts a pool exactly 2% off the market", () => {
    expect(poolLoss(base({ offMarketBps: 200n })).ok).toBe(true);
    expect(poolLoss(base({ offMarketBps: -200n })).ok).toBe(true);
  });
});
