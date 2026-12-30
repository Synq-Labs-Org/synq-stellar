import { fileURLToPath } from "node:url";
import { NativeConnection, Worker } from "@temporalio/worker";
import type { Activities } from "./activities.ts";
import { TASK_QUEUE } from "./client.ts";

export async function createWorker(options: { address: string; activities: Activities; taskQueue?: string }): Promise<{ worker: Worker; close(): Promise<void> }> {
  const connection = await NativeConnection.connect({ address: options.address });
  const worker = await Worker.create({
    connection, identity: `sync-worker-${process.pid}`, taskQueue: options.taskQueue ?? TASK_QUEUE, activities: options.activities,
    workflowsPath: fileURLToPath(new URL("./workflows.ts", import.meta.url)),
  });
  return { worker, close: () => connection.close() };
}
