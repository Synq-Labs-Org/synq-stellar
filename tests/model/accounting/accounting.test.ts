import { describe, expect, it } from "vitest";
import { apply, claim, mintNav, nav, newState, BPS, MIN_SHARES, type Config, type Fault, type Op, type State } from "./model.ts";
import { check, drain } from "./checks.ts";
import { rng, runSequence } from "./generate.ts";

const RUNS = Number(process.env.RUNS ?? 3000);
const ONLY = process.env.SEED === undefined ? undefined : Number(process.env.SEED);
const seeds = ONLY === undefined ? Array.from({ length: RUNS }, (_, i) => i + 1) : [ONLY];

const base: Config = {
  members: 3, founders: 3, positions: 2, devBps: 100n, minFirstDeposit: 1n, minLiquidBps: 0n,
  maxExposureBps: BPS, maxDebt: 10n ** 12n, repayMarginBps: 10n,
};

/** Applies operations that must all succeed, checking each one. */
function play(s: State, ...ops: Op[]): { state: State; violations: string[] } {
  const violations: string[] = [];
  for (const op of ops) {
    const { state, result } = apply(s, op);
    if (!result.ok) violations.push(`${op.op}: ${result.error}`);
    violations.push(...check(s, op, state, result));
    s = state;
  }
  return { state: s, violations };
}
const dep = (member: number, amount: bigint): Op => ({ op: "deposit", member, amount, minShares: 1n });
const req = (member: number, shares: bigint): Op => ({ op: "request_redeem", member, shares, minOut: 0n, ttl: 1000n });

describe("random sequences", () => {
  it("keep every property", () => {
    const failures = seeds.flatMap((seed) => runSequence(seed).violations.slice(0, 1).map((v) => `SEED=${seed} ${v}`));
    expect(failures.slice(0, 10)).toEqual([]);
  }, 300_000);

  it("reach every operation successfully", () => {
    const reached = new Set<string>();
    for (const seed of seeds.slice(0, 300)) {
      const run = runSequence(seed);
      let s = newState(run.cfg);
      for (const op of run.ops) {
        const { state, result } = apply(s, op);
        if (result.ok) reached.add(op.op);
        s = state;
      }
    }
    if (ONLY === undefined) expect(reached.size).toBe(18);
  }, 60_000);

  it("replay identically from the seed", () => {
    expect(runSequence(7).ops).toEqual(runSequence(7).ops);
  });

  it("never pays out more than was put in when the deposit is undone at once", () => {
    for (const seed of seeds.slice(0, 500)) {
      const { state } = runSequence(seed, 60);
      const r = rng(seed ^ 0x5a5a);
      const amount = 10_000n + r.upto(10n ** 9n);
      const first = apply(state, dep(0, amount));
      if (!first.result.ok || state.totalShares === 0n) continue;
      expect(claim(first.state, first.result.value)).toBeLessThanOrEqual(amount);
      // The newcomer loses at most one share unit plus one atom, and the venue margin (VENUES.md).
      const margin = mintNav(state) - nav(state);
      const paid = nav(state) === 0n ? 0n : (amount * margin) / mintNav(state);
      expect(claim(first.state, first.result.value)).toBeGreaterThanOrEqual(amount - paid - mintNav(state) / state.totalShares - 2n);
    }
  });
});

describe("attacks", () => {
  it("a donation buys nothing and costs the next depositor nothing", () => {
    const run = play(newState(base), dep(0, MIN_SHARES), { op: "donate", member: 0, amount: 10n ** 12n }, dep(1, 1_000_000n));
    expect(run.violations).toEqual([]);
    expect(claim(run.state, run.state.shares[1]!)).toBe(1_000_000n);
  });

  it("a price jump after a minimal first mint cannot take more than one share unit from a newcomer", () => {
    const seeded = play(newState(base), dep(0, MIN_SHARES), { op: "enter", pos: 0, amount: MIN_SHARES },
      { op: "price", pos: 0, bps: 1_000_000_000n });
    const price = nav(seeded.state) / seeded.state.totalShares;
    const victim = 10n ** 10n;
    const after = play(seeded.state, dep(1, victim));
    expect([...seeded.violations, ...after.violations]).toEqual([]);
    // VENUES.md: a depositor also pays up to dev/(1+dev) while venue positions are open (devBps 100 here).
    expect(victim - claim(after.state, after.state.shares[1]!)).toBeLessThanOrEqual(price + (victim * base.devBps) / (BPS + base.devBps) + 1n);
  });

  it("earmarked cash cannot be taken by another request", () => {
    const run = play(newState(base), dep(0, 100_000n), dep(1, 100_000n), { op: "enter", pos: 0, amount: 200_000n },
      req(0, 100_000n), req(1, 100_000n), { op: "unwind_for_exit", member: 0, id: 1, pos: 0 });
    expect(run.violations).toEqual([]);
    expect(apply(run.state, { op: "execute_redeem", id: 2 }).result).toEqual({ ok: false, error: "InsufficientLiquidity" });
    expect(drain(run.state)).toEqual([]);
  });

  it("borrowing is refused with more than one founder", () => {
    expect(apply(newState(base), { op: "borrow", amount: 1n }).result).toEqual({ ok: false, error: "BorrowDenied" });
  });
});

// Behaviour the written spec permits and that moves value between members or to a newcomer. The model keeps
// it; these tests record it so that a change of mind is visible.
describe("open points in the spec", () => {
  it("slippage of one member's unwind is shared by everyone", () => {
    const start = play(newState(base), dep(0, 1_000_000n), dep(1, 1_000_000n), { op: "enter", pos: 0, amount: 2_000_000n });
    // One bps inside the bound: a fill exactly at the bound can be refused by floor rounding.
    start.state.positions[0]!.slipBps = base.devBps - 1n;
    const before = claim(start.state, start.state.shares[1]!);
    const run = play(start.state, req(0, 1_000_000n), { op: "unwind_for_exit", member: 0, id: 1, pos: 0 });
    expect(run.violations).toEqual([]);
    expect(before - claim(run.state, run.state.shares[1]!)).toBeGreaterThan(4_000n);
  });

  it("a position left behind with no shares goes to the next first depositor", () => {
    const run = play(newState({ ...base, devBps: 500n }), dep(0, 10_001n), { op: "price", pos: 0, bps: 30_000n },
      { op: "enter", pos: 0, amount: 10_001n }, { op: "price", pos: 0, bps: 3_334n }, req(0, 10_001n));
    // Receipts worth less than one atom stay behind after the last exit, then appreciate.
    let s = play(run.state, { op: "unwind_for_exit", member: 0, id: 1, pos: 0 }).state;
    s = play(s, { op: "execute_redeem", id: 1 }).state;
    expect(s.totalShares).toBe(0n);
    s.positions[0]!.receipts += 3n;
    s = play(s, { op: "price", pos: 0, bps: 100_000_000n }).state;
    const first = apply(s, dep(1, MIN_SHARES));
    expect(first.result.ok).toBe(true);
    expect(claim(first.state, first.state.shares[1]!)).toBeGreaterThan(MIN_SHARES);
  });

  it("interest on debt left after the last exit is paid by the next depositor", () => {
    const solo = { ...base, members: 2, founders: 1 };
    const run = play(newState(solo), dep(0, 1_000_000n), { op: "borrow", amount: 500_000n }, req(0, 1_000_000n),
      { op: "execute_redeem", id: 1 }, { op: "interest", amount: 5_000n }, dep(1, 1_000_000n));
    expect(run.state.debt).toBe(505_000n);
    expect(claim(run.state, run.state.shares[1]!)).toBe(995_000n);
  });
});

describe("the checks can fail", () => {
  const faults: Fault[] = [
    "mint-rounds-up", "payout-rounds-up", "donation-in-nav", "earmarks-ignored", "expiry-not-cancellable",
    "debt-not-subtracted", "no-deviation-bound", "no-first-mint-floor", "locked-shares-reused",
  ];
  it.each(faults)("finds %s", (fault) => {
    let found: string | undefined;
    for (let seed = 1; seed <= 3000 && found === undefined; seed++) found = runSequence(seed, 120, [fault]).violations[0];
    expect(found).toBeDefined();
    console.log(`${fault}: ${found}`);
  }, 120_000);
});
