/** Idempotent activities: each may run any number of times, including after a crash. */
import { ApplicationFailure } from "@temporalio/activity";
import { Refusal } from "@sync-stellar/domain";
import { readExecution, type ExecutionStatus } from "@sync-stellar/execution-worker/outbox";
import type { Pool } from "@sync-stellar/ledger";
import { fundingStep, type FundingStep, type FundingSteps } from "./funding-step.ts";

export interface ActivityDeps {
  readonly pool: Pool;
  readonly funding: FundingSteps;
  /** Unix seconds. */
  readonly now: () => number;
}

/** A provider's error can carry its keyed URL or reply. Temporal stores and the worker prints only this. */
async function redacted<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApplicationFailure) throw error;
    // Only an unknown id escapes as a refusal here, and waiting cannot create it.
    if (error instanceof Refusal) throw ApplicationFailure.nonRetryable(error.code, error.code);
    throw ApplicationFailure.retryable("a provider or database call failed", "PROVIDER_ERROR");
  }
}

export function createActivities(deps: ActivityDeps) {
  return {
    /** Read only. The execution worker owns every transition; this never signs or submits. */
    executionStatus: (actionKey: string): Promise<ExecutionStatus> => redacted(async () => {
      const status = await readExecution(deps.pool, actionKey);
      if (!status) throw ApplicationFailure.nonRetryable("no such action in the outbox", "EXECUTION_NOT_FOUND");
      return status;
    }),
    advanceFunding: (intentId: string): Promise<FundingStep> => redacted(() => fundingStep(deps.funding, intentId, deps.now())),
  };
}

export type Activities = ReturnType<typeof createActivities>;
