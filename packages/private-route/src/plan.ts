/**
 * "Put N into a group (or lending) privately" and "bring it back", as steps. Where the money is comes from the ledger
 * alone. The journal of hashes only stops a step being sent while an earlier send of it has no answer, and money going
 * in being sent twice. No network here.
 */
import type { Coin } from "./calls.ts";

export type Step = "open" | "fund" | "enter" | "cancel_queue" | "leave" | "return" | "close";
export type Status = "PENDING" | "SUCCESS" | "FAILED" | "EXPIRED";
/** EXPIRED: the node has passed the time bound and never included it. Anything less certain stays PENDING. */
export interface Attempt { readonly step: Step; readonly hash: string; readonly status: Status; readonly ledger?: number | undefined }

export interface Facts {
  /** The oldest ledger any of these was read at. */
  readonly ledger: number;
  readonly exists: boolean;
  /** Ever existed, though it may be closed now. */
  readonly seenBefore: boolean;
  /** What can be paid out of the address now. */
  readonly spendable: Readonly<Record<Coin, bigint>>;
  /** XLM the address holds and cannot pay out while it has to carry its own reserve. */
  readonly held: bigint;
  /** Shares of the group's vault, or the pool's supply tokens. */
  readonly inside: bigint;
  /** Shares a queued withdrawal holds. */
  readonly locked: bigint;
}

export type Journey =
  | { readonly direction: "in"; readonly coin: Coin; readonly amount: bigint }
  | { readonly direction: "back"; readonly maxPayIn: Readonly<Record<Coin, bigint>>; readonly payInsPaused: boolean };

export type Next =
  | { kind: "do"; step: Step; coin?: Coin; amount?: bigint }
  | { kind: "look_up"; step: Step; hash: string }
  | { kind: "read_again" }
  | { kind: "done" }
  | { kind: "stop"; reason: "NO_JOURNAL" | "ADDRESS_USED" | "SHORT" | "PAY_INS_PAUSED" | "RESERVE_HELD" | "NOTHING_ARRIVED" };

export type Place = { place: "private_balance" } | { place: "one_time_address"; coin: Coin; amount: bigint } | { place: "inside" | "queued"; units: bigint };

export function whereIsIt(facts: Facts): Place[] {
  const found: Place[] = [];
  for (const coin of ["XLM", "DOLLAR"] as const) {
    const amount = facts.spendable[coin] + (coin === "XLM" ? facts.held : 0n);
    if (amount > 0n) found.push({ place: "one_time_address", coin, amount });
  }
  if (facts.inside - facts.locked > 0n) found.push({ place: "inside", units: facts.inside - facts.locked });
  if (facts.locked > 0n) found.push({ place: "queued", units: facts.locked });
  return found.length ? found : [{ place: "private_balance" }];
}

/** `journal` is null when the device that made it is lost: money is then only ever brought back. */
export function plan(journey: Journey, facts: Facts, journal: readonly Attempt[] | null): { where: Place[]; next: Next } {
  return { where: whereIsIt(facts), next: next(journey, facts, journal) };
}

function next(journey: Journey, facts: Facts, journal: readonly Attempt[] | null): Next {
  const attempts = journal ?? [];
  const pending = attempts.find((a) => a.status === "PENDING");
  if (pending) return { kind: "look_up", step: pending.step, hash: pending.hash };
  // A read older than a send that succeeded could make that step look undone.
  if (attempts.some((a) => a.status === "SUCCESS" && (a.ledger === undefined || a.ledger > facts.ledger))) return { kind: "read_again" };
  const done = (step: Step) => attempts.some((a) => a.step === step && a.status === "SUCCESS");

  if (journey.direction === "in") {
    // Money already inside may be from an earlier time, so only this journey's own send counts as done.
    if (done("enter")) return { kind: "done" };
    if (journal === null) return facts.inside > 0n ? { kind: "done" } : { kind: "stop", reason: "NO_JOURNAL" };
    const { coin, amount } = journey;
    if (!facts.exists) return facts.seenBefore || done("open") ? { kind: "stop", reason: "ADDRESS_USED" } : { kind: "do", step: "open" };
    if (facts.spendable[coin] >= amount) return { kind: "do", step: "enter", coin, amount };
    if (!done("fund")) return { kind: "do", step: "fund", coin, amount };
    return { kind: "stop", reason: facts.spendable[coin] > 0n ? "SHORT" : "NOTHING_ARRIVED" };
  }

  if (facts.locked > 0n) return { kind: "do", step: "cancel_queue" };
  if (facts.inside > 0n) return { kind: "do", step: "leave", amount: facts.inside };
  for (const coin of ["XLM", "DOLLAR"] as const) {
    const have = facts.spendable[coin];
    if (have === 0n) continue;
    const max = journey.maxPayIn[coin];
    if (journey.payInsPaused || max <= 0n) return { kind: "stop", reason: "PAY_INS_PAUSED" };
    return { kind: "do", step: "return", coin, amount: have < max ? have : max };
  }
  if (facts.held > 0n) return { kind: "stop", reason: "RESERVE_HELD" };
  return facts.exists ? { kind: "do", step: "close" } : { kind: "done" };
}
