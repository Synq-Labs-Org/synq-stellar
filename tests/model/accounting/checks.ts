// Properties that must hold after every step. They recompute NAV from the raw state on purpose, so that a
// mistake in the model's own nav() is caught.
import { BPS, MIN_SHARES, apply, ceilDiv, earmarked, locked, value, type Op, type Result, type State } from "./model.ts";

export const trueNav = (s: State) => s.idle + s.positions.reduce((a, p) => a + value(p, p.receipts), 0n) - s.debt;
const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
const tokens = (s: State) => sum(s.wallets) + s.idle + s.donated + s.market;

const MEMBER_OPS = new Set(["deposit", "deposit_from", "register_intent", "donate", "request_redeem", "cancel_redeem", "execute_redeem"]);

export function invariants(s: State): string[] {
  const bad: string[] = [];
  if (sum(s.shares) !== s.totalShares) bad.push("shares: balances do not add up to the total");
  s.shares.forEach((balance, m) => {
    if (locked(s, m) > balance) bad.push("shares: more locked than held");
  });
  if (s.idle < 0n || s.debt < 0n || s.positions.some((p) => p.receipts < 0n)) bad.push("state: negative amount");
  if (earmarked(s) > s.idle) bad.push("earmarks: not covered by cash");
  return bad;
}

export function check(before: State, op: Op, after: State, result: Result): string[] {
  if (!result.ok) return [];
  const bad = invariants(after);
  if (tokens(after) !== tokens(before)) bad.push("conservation: tokens appeared or vanished");
  const a = trueNav(before);
  const b = trueNav(after);
  const s = before.totalShares;
  const t = after.totalShares;

  // Price per share never falls through a member's action, exactly.
  if (MEMBER_OPS.has(op.op) && s > 0n && t > 0n && a >= 0n && b * s < a * t) bad.push("dilution: price per share fell");

  if (op.op === "deposit" || op.op === "deposit_from") {
    const amount = op.amount;
    if (b - a !== amount) bad.push("conservation: deposit changed NAV by another amount");
    if (s === 0n && result.value < MIN_SHARES) bad.push("inflation: first mint below the floor");
    const venues = before.positions.reduce((sum, p) => sum + value(p, p.receipts), 0n);
    const priced = a + ceilDiv(venues * before.cfg.devBps, BPS);
    if (s > 0n && (result.value * priced > amount * s || (result.value + 1n) * priced <= amount * s)) bad.push("rounding: mint is not the floor");
  }
  if (op.op === "execute_redeem") {
    const shares = before.requests.get(op.id)!.shares;
    if (a - b !== result.value) bad.push("conservation: payout differs from the NAV removed");
    if (result.value * s > shares * a || (result.value + 1n) * s <= shares * a) bad.push("rounding: payout is not the floor");
    if (result.value > before.idle - earmarked(before, op.id)) bad.push("earmarks: paid from another request's cash");
  }
  if (op.op === "donate" && a !== b) bad.push("donation: NAV moved");
  if (op.op === "borrow" || op.op === "repay") {
    if (a !== b) bad.push("conservation: debt operation changed NAV");
  }
  if (op.op === "enter" || op.op === "exit" || op.op === "unwind_for_exit") {
    // A trade may cost at most the allowed deviation on what was traded, plus one atom of rounding.
    const p = before.positions[op.pos]!;
    const traded = op.op === "enter" ? op.amount : value(p, p.receipts - after.positions[op.pos]!.receipts);
    const allowed = (traded * before.cfg.devBps + BPS - 1n) / BPS + 1n;
    if (b < a - allowed) bad.push("deviation: trade cost more than the bound");
    if (b > a + 1n) bad.push("conservation: trade created value");
  }
  return bad;
}

/**
 * Every member can always leave: after expiry anyone clears old requests, then each member redeems all
 * shares, unwinding positions as needed. Runs on a copy with liquidity and fair prices restored.
 */
export function drain(state: State): string[] {
  let s: State = { ...state, positions: state.positions.map((p) => ({ ...p, liquidBps: BPS, slipBps: 0n })) };
  const step = (op: Op) => {
    const { state: next, result } = apply(s, op);
    const bad = check(s, op, next, result);
    s = next;
    return { result, bad };
  };
  const out: string[] = [];
  out.push(...step({ op: "advance", seconds: 31n * 86_400n }).bad);
  for (const id of [...s.requests.keys()]) {
    const { result, bad } = step({ op: "cancel_redeem", caller: -1, id });
    out.push(...bad);
    if (!result.ok) return [...out, "stuck: an expired request cannot be cancelled"];
  }
  if (trueNav(s) < 0n) return out; // insolvent: nothing left to share
  for (let m = 0; m < s.cfg.members; m++) {
    if (s.shares[m] === 0n) continue;
    const request = step({ op: "request_redeem", member: m, shares: s.shares[m]!, minOut: 0n, ttl: 100n });
    out.push(...request.bad);
    if (!request.result.ok) return [...out, "stuck: cannot request"];
    const id = Number(request.result.value);
    for (let pos = 0; pos < s.cfg.positions; pos++) out.push(...step({ op: "unwind_for_exit", member: m, id, pos }).bad);
    const paid = step({ op: "execute_redeem", id });
    out.push(...paid.bad);
    if (!paid.result.ok) return [...out, `stuck: member cannot exit (${paid.result.error})`];
  }
  if (s.totalShares !== 0n) out.push("stuck: shares left after everyone exited");
  return out;
}
