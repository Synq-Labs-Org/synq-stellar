/**
 * Runs one slot. Every call is safe to repeat, including after a crash at any point: the slot row is claimed with
 * its order before anything is submitted, the executor is idempotent by action key, and it is asked what it knows
 * before anything new is queued.
 */
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import {
  closesAt, mandateProblem, opensAt, periodIndex, slotActionKey, slotNonce, type DcaSchedule, type MandateView,
} from "./schedule.ts";
import {
  committed, endSchedule, insertSlot, readSchedule, readSlot, readSlots, updateSlot, type ScheduleStatus, type SlotOrder, type SlotState,
} from "./store.ts";

export interface SlotAction extends SlotOrder {
  readonly actionKey: string;
  readonly nonce: string;
  readonly groupId: string;
  readonly vault: string;
  readonly venue: string;
  readonly mandateHash: string;
  readonly epoch: number;
}

/** PENDING covers "unknown": it is never treated as not having happened. FAILED means proven to have had no effect. */
export type ExecutionView =
  /** `unsent` means queued but provably never sent, so it may still be withdrawn. */
  | { readonly state: "PENDING"; readonly txHash: string | null; readonly unsent?: boolean }
  | { readonly state: "FILLED"; readonly txHash: string; readonly received: bigint }
  | { readonly state: "FAILED"; readonly txHash: string | null; readonly reason: string };

export interface DcaPorts {
  /** The chain's active mandate for this vault. Must throw, not return null, when it cannot be read. */
  mandate(schedule: DcaSchedule): Promise<MandateView | null>;
  /** A reason outside the mandate to end the schedule, such as a member stopping it, or null. */
  blocked?(schedule: DcaSchedule): Promise<string | null>;
  /** A fresh quote against the oracle. Throws a Refusal when the slot should not buy now. */
  quote(schedule: DcaSchedule, deadline: number): Promise<Omit<SlotOrder, "deadline">>;
  /** What is already known about an action key, without creating anything. */
  find(actionKey: string): Promise<ExecutionView | null>;
  /** Closes an action that was never sent. Anything that may have been sent is left as it is. */
  drop(actionKey: string, reason: string): Promise<ExecutionView>;
  /** Queues the action, or advances the one that owns the key. Never creates a second transaction for a key,
   *  including when called concurrently. */
  submit(action: SlotAction): Promise<ExecutionView>;
}

export interface DcaDeps {
  readonly pool: Pool;
  readonly ports: DcaPorts;
  /** Unix seconds. */
  readonly now: () => number;
  /** Fault injection: a throw or exit here behaves like the process dying at that point. */
  readonly checkpoint?: (point: "after_claim" | "after_submit") => void;
}

export type SlotResult =
  | { readonly settled: true; readonly state: SlotState; readonly reason: string | null }
  | { readonly settled: false; readonly state: "PENDING" | "DEFERRED"; readonly reason: string | null };

export type NextSlot =
  | { readonly done: true; readonly status: ScheduleStatus; readonly reason: string | null }
  | { readonly done: false; readonly slot: number; readonly opensAt: number };

const settled = (state: SlotState, reason: string | null): SlotResult => ({ settled: true, state, reason });

export async function runSlot(deps: DcaDeps, scheduleId: string, slot: number): Promise<SlotResult> {
  const { pool, ports } = deps;
  const { schedule } = await readSchedule(pool, scheduleId);
  if (!Number.isInteger(slot) || slot < 0 || slot >= schedule.slots) throw new Refusal("SLOT_OUT_OF_RANGE", { slot: String(slot) });
  if (!(await readSlot(pool, scheduleId, slot))) {
    const claimed = await claim(deps, schedule, slot);
    if (claimed) return claimed;
    deps.checkpoint?.("after_claim");
  }
  const row = (await readSlot(pool, scheduleId, slot))!;
  if (row.state !== "CLAIMED") return settled(row.state, row.reason);

  let view = await ports.find(row.actionKey);
  if (!view || (view.state === "PENDING" && view.unsent)) {
    // Nothing was sent yet, so the slot may still be abandoned.
    const now = deps.now();
    const problem = await cancelIfUncovered(deps, schedule);
    const reason = problem ?? ((await readSchedule(pool, scheduleId)).status === "CANCELLED" ? "CANCELLED" : null)
      ?? (now >= closesAt(schedule, slot) ? "MISSED" : null);
    if (reason) {
      if (!view) {
        await updateSlot(pool, scheduleId, slot, { state: "SKIPPED", reason });
        return settled("SKIPPED", reason);
      }
      view = await ports.drop(row.actionKey, reason);
    }
  }
  if (!view || view.state === "PENDING") {
    view = await ports.submit({
      ...row.order!, actionKey: row.actionKey, nonce: slotNonce(schedule, slot), groupId: schedule.groupId,
      vault: schedule.vault, venue: schedule.venue, mandateHash: schedule.mandateHash, epoch: schedule.epoch,
    });
  }
  deps.checkpoint?.("after_submit");

  if (view.state === "PENDING") {
    await updateSlot(pool, scheduleId, slot, { state: "CLAIMED", txHash: view.txHash });
    return { settled: false, state: "PENDING", reason: null };
  }
  const next = view.state === "FILLED"
    ? { state: "FILLED" as const, txHash: view.txHash, received: view.received }
    : { state: "FAILED" as const, txHash: view.txHash, reason: view.reason };
  await updateSlot(pool, scheduleId, slot, next);
  return settled(next.state, view.state === "FAILED" ? view.reason : null);
}

async function cancelIfUncovered(deps: DcaDeps, schedule: DcaSchedule): Promise<string | null> {
  const problem = (await deps.ports.blocked?.(schedule)) ?? mandateProblem(schedule, await deps.ports.mandate(schedule), deps.now());
  if (problem) await endSchedule(deps.pool, schedule.id, "CANCELLED", problem);
  return problem;
}

/** Claims the slot or records why not. Returns null when the slot is now CLAIMED. */
async function claim(deps: DcaDeps, schedule: DcaSchedule, slot: number): Promise<SlotResult | null> {
  const { pool } = deps;
  const key = slotActionKey(schedule, slot);
  const skip = async (reason: string) => {
    await insertSlot(pool, schedule.id, slot, key, { state: "SKIPPED", reason });
    const row = (await readSlot(pool, schedule.id, slot))!;
    return row.state === "CLAIMED" ? null : settled(row.state, row.reason);
  };
  const before = deps.now();
  if (before < opensAt(schedule, slot)) return { settled: false, state: "DEFERRED", reason: "NOT_OPEN" };
  if (before >= closesAt(schedule, slot)) return skip("MISSED");
  const problem = await cancelIfUncovered(deps, schedule);
  if (problem) return skip(problem);

  let quoted: Omit<SlotOrder, "deadline">;
  try {
    quoted = await deps.ports.quote(schedule, closesAt(schedule, slot));
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    // Price off the oracle or stale: try again while the window is open, then give the slot up.
    return { settled: false, state: "DEFERRED", reason: error.code };
  }
  if (quoted.amount > schedule.amountPerSlot) throw new Refusal("OVER_CAP", { amount: String(quoted.amount) });

  return withTransaction(pool, async (db) => {
    const current = await readSchedule(db, schedule.id, true);
    if (await readSlot(db, schedule.id, slot)) return null;
    const now = deps.now();
    const reason = current.status !== "ACTIVE" ? (current.reason ?? "CANCELLED")
      : periodIndex(schedule, now) !== slot || now >= closesAt(schedule, slot) ? "MISSED"
      : (await committed(db, schedule.id)) + quoted.amount > schedule.budget ? "BUDGET_EXHAUSTED"
      : null;
    if (reason) {
      await insertSlot(db, schedule.id, slot, key, { state: "SKIPPED", reason });
      return settled("SKIPPED", reason);
    }
    await insertSlot(db, schedule.id, slot, key, { state: "CLAIMED", order: { ...quoted, deadline: closesAt(schedule, slot) } });
    return null;
  });
}

/** Gives up a deferred slot whose window has closed. */
export async function abandonSlot(deps: DcaDeps, scheduleId: string, slot: number, reason: string): Promise<boolean> {
  const { schedule } = await readSchedule(deps.pool, scheduleId);
  if (deps.now() < closesAt(schedule, slot)) return false;
  await insertSlot(deps.pool, scheduleId, slot, slotActionKey(schedule, slot), { state: "SKIPPED", reason });
  return true;
}

/**
 * The slot to work on next. Unfinished orders come first so they are reconciled even after cancellation. Periods that
 * passed unrun are recorded as missed; at most the current period can still buy.
 */
export async function planNext(deps: DcaDeps, scheduleId: string): Promise<NextSlot> {
  const { pool } = deps;
  const { schedule } = await readSchedule(pool, scheduleId);
  const open = (await readSlots(pool, scheduleId)).find((r) => r.state === "CLAIMED");
  if (open) return { done: false, slot: open.slot, opensAt: opensAt(schedule, open.slot) };
  if ((await readSchedule(pool, scheduleId)).status === "ACTIVE") await cancelIfUncovered(deps, schedule);
  const { status, reason } = await readSchedule(pool, scheduleId);
  if (status !== "ACTIVE") return { done: true, status, reason };

  const now = deps.now();
  const current = periodIndex(schedule, now);
  const rows = new Set((await readSlots(pool, scheduleId)).map((r) => r.slot));
  for (let slot = 0; slot < schedule.slots; slot++) {
    if (rows.has(slot)) continue;
    if (slot < current || now >= closesAt(schedule, slot)) {
      await insertSlot(pool, scheduleId, slot, slotActionKey(schedule, slot), { state: "SKIPPED", reason: "MISSED" });
      continue;
    }
    if ((await committed(pool, scheduleId)) + schedule.amountPerSlot > schedule.budget) {
      await endSchedule(pool, scheduleId, "COMPLETED", "BUDGET_EXHAUSTED");
      return { done: true, status: "COMPLETED", reason: "BUDGET_EXHAUSTED" };
    }
    return { done: false, slot, opensAt: opensAt(schedule, slot) };
  }
  await endSchedule(pool, scheduleId, "COMPLETED", "ALL_SLOTS_DONE");
  return { done: true, status: "COMPLETED", reason: "ALL_SLOTS_DONE" };
}
