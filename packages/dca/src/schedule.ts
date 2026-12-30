/**
 * A DCA schedule with explicit slots. Pure. A schedule is immutable and bound to one mandate version; a changed
 * mandate cancels it. Slot i may execute only in [startAt + i*period, startAt + i*period + window). A slot that was
 * missed stays missed: there is no make-up purchase and never a backlog.
 */
import { createHash } from "node:crypto";
import { Refusal, checkI128 } from "@sync-stellar/domain";

export interface DcaSchedule {
  readonly id: string;
  readonly groupId: string;
  readonly networkId: string;
  readonly vault: string;
  readonly venue: string;
  readonly mandateHash: string;
  readonly epoch: number;
  /** Unix seconds. */
  readonly startAt: number;
  readonly periodSecs: number;
  readonly windowSecs: number;
  readonly slots: number;
  /** Base atoms bought per slot. */
  readonly amountPerSlot: bigint;
  /** Base atoms the whole schedule may ever commit. */
  readonly budget: bigint;
  readonly maxSlippageBps: number;
  /** Shortfall against the oracle, fee included, above which a slot does not buy. */
  readonly maxImpactBps: number;
}

export function validateSchedule(s: DcaSchedule): DcaSchedule {
  const whole = (n: number, min: number) => Number.isSafeInteger(n) && n >= min;
  const bad = (field: string): never => { throw new Refusal("SCHEDULE_INVALID", { field }); };
  if (!s.id || s.id.includes(":")) bad("id");
  if (!whole(s.startAt, 0)) bad("startAt");
  if (!whole(s.periodSecs, 1)) bad("periodSecs");
  if (!whole(s.windowSecs, 1) || s.windowSecs > s.periodSecs) bad("windowSecs");
  if (!whole(s.slots, 1) || s.slots > 10_000) bad("slots");
  checkI128(s.amountPerSlot);
  checkI128(s.budget);
  if (s.amountPerSlot === 0n || s.budget < s.amountPerSlot) bad("budget");
  if (!whole(s.maxSlippageBps, 0) || s.maxSlippageBps >= 10_000) bad("maxSlippageBps");
  if (!whole(s.maxImpactBps, 0) || s.maxImpactBps >= 10_000) bad("maxImpactBps");
  return s;
}

export const opensAt = (s: DcaSchedule, slot: number): number => s.startAt + slot * s.periodSecs;
export const closesAt = (s: DcaSchedule, slot: number): number => opensAt(s, slot) + s.windowSecs;
/** Index of the period containing `now`; -1 before the start. */
export const periodIndex = (s: DcaSchedule, now: number): number =>
  now < s.startAt ? -1 : Math.floor((now - s.startAt) / s.periodSecs);

/** One key per slot, derived from the schedule and the slot and nothing else. */
export const slotActionKey = (s: DcaSchedule, slot: number): string => `dca:${s.networkId}:${s.vault}:${s.id}:${slot}`;
/** The ticket nonce of that slot, so the authority contract also refuses a second fill. */
export function slotNonce(of: DcaSchedule, slot: number): string;
export function slotNonce(of: { actionKey: string }): string;
export function slotNonce(of: DcaSchedule | { actionKey: string }, slot = 0): string {
  return createHash("sha256").update("actionKey" in of ? of.actionKey : slotActionKey(of, slot)).digest("hex");
}

/** The parts of the chain's active mandate a schedule depends on. */
export interface MandateView {
  readonly hash: string;
  readonly epoch: number;
  readonly paused: boolean;
  readonly agentRevoked: boolean;
  readonly expiresAt: number;
  readonly maxAction: bigint;
  /** Addresses in the mandate's pool rules. */
  readonly pools: readonly string[];
}

/** Null while the mandate still covers the schedule, otherwise the reason it must be cancelled. */
export function mandateProblem(s: DcaSchedule, m: MandateView | null, now: number): string | null {
  if (!m) return "NO_MANDATE";
  if (m.hash !== s.mandateHash || m.epoch !== s.epoch) return "MANDATE_CHANGED";
  if (m.paused) return "MANDATE_PAUSED";
  if (m.agentRevoked) return "AGENT_REVOKED";
  if (now >= m.expiresAt) return "MANDATE_EXPIRED";
  if (!m.pools.includes(s.venue)) return "VENUE_NOT_ALLOWED";
  if (s.amountPerSlot > m.maxAction) return "OVER_MAX_ACTION";
  return null;
}
