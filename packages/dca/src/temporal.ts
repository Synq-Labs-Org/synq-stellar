/**
 * Worker and client wiring. Run it on its own task queue, or in the existing workflow worker: re-export
 * "@sync-stellar/dca/workflows" from its workflows file and add `createDcaActivities(deps)` to its activities.
 */
import { fileURLToPath } from "node:url";
import { Client, WorkflowExecutionAlreadyStartedError, type WorkflowHandle } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import type { DcaActivities } from "./activities.ts";
import type { dcaWorkflow } from "./workflows.ts";

export const DCA_TASK_QUEUE = "sync-dca";

export async function createDcaWorker(options: { address: string; activities: DcaActivities; taskQueue?: string }): Promise<{ worker: Worker; close(): Promise<void> }> {
  const connection = await NativeConnection.connect({ address: options.address });
  const worker = await Worker.create({
    connection, identity: `sync-worker-${process.pid}`, taskQueue: options.taskQueue ?? DCA_TASK_QUEUE, activities: options.activities,
    workflowsPath: fileURLToPath(new URL("./workflows.ts", import.meta.url)),
  });
  return { worker, close: () => connection.close() };
}

/** Idempotent: one workflow per schedule, and a finished one is not repeated. */
export async function startDca(client: Client, scheduleId: string, taskQueue = DCA_TASK_QUEUE): Promise<WorkflowHandle<typeof dcaWorkflow>> {
  const workflowId = `dca:${scheduleId}`;
  try {
    await client.workflow.start("dcaWorkflow", {
      workflowId, taskQueue, args: [scheduleId],
      workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY", workflowIdConflictPolicy: "USE_EXISTING",
    });
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
  return client.workflow.getHandle<typeof dcaWorkflow>(workflowId);
}
