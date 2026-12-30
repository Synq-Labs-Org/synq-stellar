/** Starting a workflow is idempotent: the id is the action key, so duplicate delivery joins the same run. */
import { Client, Connection, WorkflowExecutionAlreadyStartedError, type WorkflowHandle } from "@temporalio/client";
import type { executionWorkflow, fundingWorkflow } from "./workflows.ts";

export const TASK_QUEUE = "sync-stellar";

export async function connectClient(address: string): Promise<{ client: Client; close(): Promise<void> }> {
  const connection = await Connection.connect({ address });
  return { client: new Client({ connection, identity: `sync-client-${process.pid}` }), close: () => connection.close() };
}

async function start<W extends typeof executionWorkflow | typeof fundingWorkflow>(
  client: Client, type: string, workflowId: string, argument: string, taskQueue: string,
): Promise<WorkflowHandle<W>> {
  try {
    await client.workflow.start(type, {
      workflowId, taskQueue, args: [argument],
      // A finished run is not repeated; a running one is joined.
      workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY", workflowIdConflictPolicy: "USE_EXISTING",
    });
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
  return client.workflow.getHandle<W>(workflowId);
}

export const startExecution = (client: Client, actionKey: string, taskQueue = TASK_QUEUE) =>
  start<typeof executionWorkflow>(client, "executionWorkflow", `execution:${actionKey}`, actionKey, taskQueue);

export const startFunding = (client: Client, intentId: string, taskQueue = TASK_QUEUE) =>
  start<typeof fundingWorkflow>(client, "fundingWorkflow", `funding:${intentId}`, intentId, taskQueue);
