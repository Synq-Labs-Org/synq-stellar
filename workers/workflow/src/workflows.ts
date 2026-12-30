/**
 * Deterministic: only timers, signals and activity results. Nothing here is a balance or a status of record;
 * a replay after a crash reads everything again from Postgres and the chain.
 */
import { condition, continueAsNew, defineSignal, proxyActivities, setHandler, sleep } from "@temporalio/workflow";
import type { Activities } from "./activities.ts";

const retry = { initialInterval: "1 second", backoffCoefficient: 2, maximumInterval: "1 minute" } as const;
// A status read is quick, so one lost to a dead worker is retried quickly. A funding pass may wait on the chain.
const { executionStatus } = proxyActivities<Activities>({ startToCloseTimeout: "10 seconds", retry });
const { advanceFunding } = proxyActivities<Activities>({ startToCloseTimeout: "5 minutes", retry });

/** Wakes a waiting workflow early, for example when a wallet reports a transaction hash. */
export const nudge = defineSignal("nudge");

/** Keeps histories bounded. */
const MAX_ROUNDS = 200;

/** Follows one queued action until the execution worker has a final answer. UNKNOWN is not final. */
export async function executionWorkflow(actionKey: string): Promise<{ state: string; txHash: string | null; denialCode: string | null }> {
  let woken = false;
  setHandler(nudge, () => { woken = true; });
  let delay = 1;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const s = await executionStatus(actionKey);
    if (s.done) return { state: s.state, txHash: s.txHash, denialCode: s.denialCode };
    await condition(() => woken, delay * 1000);
    woken = false;
    delay = Math.min(delay * 2, 30);
  }
  return continueAsNew<typeof executionWorkflow>(actionKey);
}

export async function fundingWorkflow(intentId: string): Promise<{ outcome: string; state: string }> {
  let woken = false;
  setHandler(nudge, () => { woken = true; });
  let delay = 2;
  let previous = "";
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const step = await advanceFunding(intentId);
    if (step.outcome) return { outcome: step.outcome, state: step.state };
    // Before anything moved the member is usually about to sign or send, so the wait stays short.
    delay = step.state === previous ? Math.min(delay * 2, step.state === "CREATED" || step.state === "READY" ? 15 : 300) : 2;
    previous = step.state;
    const wait = Math.max(delay, step.retryAfterSeconds ?? 0);
    if (await condition(() => woken, wait * 1000)) {
      woken = false;
      delay = 2;
    }
  }
  await sleep("5 minutes");
  return continueAsNew<typeof fundingWorkflow>(intentId);
}
