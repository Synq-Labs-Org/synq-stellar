/** Idempotent activities: each may run any number of times, including after a crash. */
import { Context } from "@temporalio/activity";
import { abandonSlot, planNext, runSlot, type DcaDeps, type NextSlot, type SlotResult } from "./runner.ts";

/** A dead worker is noticed by its missing heartbeat, so a retry does not wait for the full activity timeout. */
export const HEARTBEAT_MS = 2000;

async function beating<T>(work: () => Promise<T>): Promise<T> {
  const context = Context.current();
  const timer = setInterval(() => context.heartbeat(), HEARTBEAT_MS);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

export function createDcaActivities(deps: DcaDeps) {
  return {
    dcaPlanNext: (scheduleId: string): Promise<NextSlot> => beating(() => planNext(deps, scheduleId)),
    dcaRunSlot: (scheduleId: string, slot: number): Promise<SlotResult> =>
      beating(async () => {
        const result = await runSlot(deps, scheduleId, slot);
        if (!result.settled && result.state === "DEFERRED" && result.reason !== "NOT_OPEN"
          && (await abandonSlot(deps, scheduleId, slot, result.reason!))) {
          return { settled: true, state: "SKIPPED", reason: result.reason };
        }
        return result;
      }),
  };
}

export type DcaActivities = ReturnType<typeof createDcaActivities>;
