/** Facts a person could be told before money leaves the pool or comes back. Each is what anybody watching could see. */
import type { Coin } from "./calls.ts";

export const SOON_SECONDS = 3600;
export const SAME_WINDOW_SECONDS = 86_400;
/** Amounts within one part in a hundred read as the same. */
const CLOSE_PARTS = 100n;

/** A public movement: paying in from a named address, or the pool paying somebody. Times are ledger seconds. */
export interface Movement { readonly coin: Coin; readonly amount: bigint; readonly time: number }

export type Warning =
  | { kind: "SAME_AMOUNT"; amountBefore: bigint; amountNow: bigint; secondsApart: number }
  | { kind: "SOON_AFTER_PAY_IN"; secondsApart: number }
  | { kind: "KNOWN_ADDRESS"; address: string };

const close = (a: bigint, b: bigint) => (a > b ? a - b : b - a) * CLOSE_PARTS <= (a > b ? a : b);

export function warnings(input: {
  now: Movement;
  /** This person's own public movements on the other side: pay-ins before a payout, payouts before a pay-in. */
  earlier: readonly Movement[];
  /** Set when a fresh one-time address is about to be paid for the first time. */
  lastPayIn?: number | undefined;
  /** Set when money is to leave to a plain address. */
  destination?: string | undefined;
  known: readonly string[];
}): Warning[] {
  const found: Warning[] = [];
  const same = input.earlier
    .filter((m) => m.coin === input.now.coin && m.time <= input.now.time && input.now.time - m.time <= SAME_WINDOW_SECONDS && close(m.amount, input.now.amount))
    .sort((a, b) => b.time - a.time)[0];
  if (same) found.push({ kind: "SAME_AMOUNT", amountBefore: same.amount, amountNow: input.now.amount, secondsApart: input.now.time - same.time });
  if (input.lastPayIn !== undefined && input.now.time >= input.lastPayIn && input.now.time - input.lastPayIn <= SOON_SECONDS) {
    found.push({ kind: "SOON_AFTER_PAY_IN", secondsApart: input.now.time - input.lastPayIn });
  }
  if (input.destination !== undefined && input.known.includes(input.destination)) found.push({ kind: "KNOWN_ADDRESS", address: input.destination });
  return found;
}
