// Seeded random sequences. The same seed always gives the same configuration and operations.
import { BPS, MAX_DEADLINE, MIN_SHARES, apply, claim, earmarked, locked, newState, value, type Config, type Fault, type Op, type State } from "./model.ts";
import { check, drain } from "./checks.ts";

export function rng(seed: number) {
  let x = seed >>> 0;
  const next = () => { // mulberry32
    x = (x + 0x6d2b79f5) >>> 0;
    let t = x;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]) => xs[int(xs.length)]!;
  /** Uniform-ish value in [0, max]. */
  const upto = (max: bigint) => (max <= 0n ? 0n : (BigInt(int(2 ** 30)) * BigInt(int(2 ** 30))) % (max + 1n));
  return { next, int, pick, upto };
}
export type Rng = ReturnType<typeof rng>;

export function config(r: Rng): Config {
  const founders = r.pick([1, 1, 2, 3]);
  return {
    members: founders === 1 ? r.pick([1, 1, 3]) : r.pick([founders, 4]),
    founders,
    positions: 2,
    devBps: r.pick([0n, 50n, 100n, 500n]),
    minFirstDeposit: r.pick([1n, 10_000n, 1_000_000n]),
    minLiquidBps: r.pick([0n, 1_000n, 5_000n]),
    maxExposureBps: r.pick([5_000n, BPS]),
    maxDebt: 10n ** 9n,
    repayMarginBps: 10n,
  };
}

/** Mostly sensible amounts, sometimes edge or invalid ones. */
function amount(r: Rng, max: bigint): bigint {
  switch (r.int(10)) {
    case 0: return r.pick([0n, 1n, 2n, 3n]);
    case 1: return max;
    case 2: return max + 1n;
    case 3: return MIN_SHARES + BigInt(r.int(5)) - 2n;
    case 4: return r.upto(100n);
    default: return r.upto(max);
  }
}

export function nextOp(r: Rng, s: State): Op {
  // One-founder groups model the debt sandbox; members beyond the founder join by a later mandate version.
  const member = r.int(s.cfg.members);
  const ids = [...s.requests.keys()];
  const id = ids.length ? r.pick(ids) : 1;
  const owner = s.requests.get(id)?.member ?? member;
  const pos = r.int(s.cfg.positions);
  const p = s.positions[pos]!;
  if (s.paused && r.next() < 0.3) return { op: "pause", paused: false };
  // Exercise unwinding: head for requests that the free cash cannot pay.
  const short = ids.filter((i) => {
    const q = s.requests.get(i)!;
    return q.deadline >= s.now && claim(s, q.shares) > s.idle - earmarked(s, i);
  });
  if (short.length && r.next() < 0.4) {
    const i = r.pick(short);
    const held = s.positions.flatMap((q, n) => (q.receipts > 0n ? [n] : []));
    return { op: "unwind_for_exit", member: s.requests.get(i)!.member, id: i, pos: held.length ? r.pick(held) : pos };
  }
  if (s.totalShares > 0n && s.positions.every((q) => q.receipts === 0n) && r.next() < 0.15) {
    return { op: "enter", pos, amount: (s.idle * (BPS - s.cfg.minLiquidBps)) / BPS / r.pick([1n, 2n]) };
  }
  let kind = r.int(100);
  if (!ids.length && kind >= 40 && kind < 66) kind = 30; // nothing to act on yet
  if (kind < 18) return { op: "deposit", member, amount: amount(r, 10n ** 9n), minShares: r.pick([1n, 1n, MIN_SHARES]) };
  if (kind < 21) return { op: "register_intent", member, maxAmount: amount(r, 10n ** 9n), minShares: r.pick([MIN_SHARES, MIN_SHARES - 1n, 50_000n]), ttl: BigInt(r.int(100_000)) };
  if (kind < 25) return { op: "deposit_from", intent: r.int(s.intents.length + 1), amount: amount(r, s.intents.at(-1)?.maxAmount ?? 1n) };
  if (kind < 27) return { op: "donate", member, amount: amount(r, 10n ** 12n) };
  if (kind < 40) return { op: "request_redeem", member, shares: amount(r, s.shares[member]! - locked(s, member)), minOut: r.next() < 0.8 ? 0n : claim(s, s.shares[member]!), ttl: r.pick([1n, 1_000n, 86_400n, MAX_DEADLINE, MAX_DEADLINE + 1n]) };
  if (kind < 43) return { op: "cancel_redeem", caller: r.next() < 0.6 ? owner : member, id };
  if (kind < 45) return { op: "release_excess", id };
  if (kind < 58) return { op: "execute_redeem", id };
  if (kind < 66) return { op: "unwind_for_exit", member: r.next() < 0.9 ? owner : member, id, pos };
  if (kind < 75) return { op: "enter", pos, amount: r.next() < 0.4 ? s.idle : amount(r, s.idle) };
  if (kind < 79) return { op: "exit", pos, amount: amount(r, value(p, p.receipts)) };
  if (kind < 83) return { op: "borrow", amount: amount(r, 10n ** 8n) };
  if (kind < 86) return { op: "repay", amount: s.debt + BigInt(r.int(3)) * (s.debt / 1000n) - BigInt(r.int(2)) * (s.debt / 2n) };
  if (kind < 92) return { op: "price", pos, bps: r.pick([10_000n, 10_001n, 10_100n, 12_345n, 30_000n, 9_999n, 9_000n, 3_333n, r.next() < 0.2 ? 0n : 9_900n]) };
  if (kind < 94) return { op: "interest", amount: 1n + r.upto(s.debt / 100n) };
  if (kind < 98) return { op: "advance", seconds: r.pick([1n, 1n, 60n, 3_600n, 86_400n, MAX_DEADLINE]) };
  return { op: "pause", paused: !s.paused && r.next() < 0.5 };
}

export interface Run { cfg: Config; ops: Op[]; state: State; violations: string[] }

export function runSequence(seed: number, length = 120, faults: Fault[] = [], override: Partial<Config> = {}): Run {
  const r = rng(seed);
  const cfg = { ...config(r), ...override };
  let state = newState(cfg, faults);
  const ops: Op[] = [];
  const violations: string[] = [];
  for (let i = 0; i < length && violations.length === 0; i++) {
    const op: Op = r.next() < 0.1
      ? { op: "venue", pos: r.int(cfg.positions), slipBps: r.pick([0n, 0n, cfg.devBps / 2n, cfg.devBps, cfg.devBps + 200n]), liquidBps: r.pick([BPS, BPS, 5_000n, 0n]) }
      : nextOp(r, state);
    ops.push(op);
    const { state: next, result } = apply(state, op);
    violations.push(...check(state, op, next, result).map((v) => `step ${i} ${op.op}: ${v}`));
    state = next;
    if (i % 20 === 19 || i === length - 1) violations.push(...drain(state).map((v) => `drain after step ${i}: ${v}`));
  }
  return { cfg, ops, state, violations };
}
