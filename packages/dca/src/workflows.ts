/** Deterministic: timers, signals and activity results only. Every fact is read again from Postgres and the chain. */
import { condition, continueAsNew, defineSignal, proxyActivities, setHandler } from "@temporalio/workflow";
import type { DcaActivities } from "./activities.ts";

const { dcaPlanNext, dcaRunSlot } = proxyActivities<DcaActivities>({
  startToCloseTimeout: "5 minutes",
  heartbeatTimeout: "10 seconds",
  retry: { initialInterval: "1 second", backoffCoefficient: 2, maximumInterval: "1 minute" },
});

/** Wakes the workflow early: a mandate change, a cancellation or a confirmed transaction. */
export const dcaNudge = defineSignal("dcaNudge");

const MAX_ROUNDS = 200;

export async function dcaWorkflow(scheduleId: string): Promise<{ status: string; reason: string | null }> {
  let woken = false;
  setHandler(dcaNudge, () => { woken = true; });
  let backoff = 2;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const next = await dcaPlanNext(scheduleId);
    if (next.done) return { status: next.status, reason: next.reason };
    const wait = next.opensAt * 1000 - Date.now();
    if (wait > 0) {
      // Plan again after waking, so a cancelled or changed schedule never runs on an old plan.
      await condition(() => woken, wait);
      woken = false;
      continue;
    }
    const result = await dcaRunSlot(scheduleId, next.slot);
    if (result.settled) {
      backoff = 2;
      continue;
    }
    await condition(() => woken, backoff * 1000);
    woken = false;
    backoff = Math.min(backoff * 2, 60);
  }
  return continueAsNew<typeof dcaWorkflow>(scheduleId);
}
