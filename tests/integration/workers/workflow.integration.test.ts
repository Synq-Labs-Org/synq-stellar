/** Real Temporal and Postgres from infra/compose.yaml, own task queue and database; fixture RPC and funding (LOCAL_UNIT data). */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createActivities } from "../../../workers/workflow/src/activities.ts";
import { connectClient, startExecution, startFunding } from "../../../workers/workflow/src/client.ts";
import { createWorker } from "../../../workers/workflow/src/worker.ts";
import { fixtureFunding } from "../../../workers/workflow/test/fixture-funding.ts";
import { harness, seededDatabase, type Db } from "./support.ts";

const ADDRESS = process.env.SYNC_TEST_TEMPORAL_ADDRESS ?? "127.0.0.1:57239";
const queue = () => `sync-test-${randomUUID()}`;

let db: Db;
let temporal: Awaited<ReturnType<typeof connectClient>>;
const started: string[] = [];
const children: ChildProcess[] = [];

beforeAll(async () => {
  db = await seededDatabase();
  temporal = await connectClient(ADDRESS);
});

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  for (const workflowId of started) {
    await temporal.client.workflow.getHandle(workflowId).terminate("test cleanup").catch(() => {});
    await temporal.client.workflowService.deleteWorkflowExecution({ namespace: "default", workflowExecution: { workflowId } }).catch(() => {});
  }
  await temporal.close();
  await db.drop();
});

/** Runs an in-process worker for the duration of `fn`. */
async function withWorker<T>(taskQueue: string, funding: ReturnType<typeof fixtureFunding>["funding"], fn: () => Promise<T>): Promise<T> {
  const { worker, close } = await createWorker({ address: ADDRESS, taskQueue, activities: createActivities({ pool: db.pool, funding, now: () => 1000 }) });
  try {
    return await worker.runUntil(fn);
  } finally {
    await close();
  }
}

async function killableWorker(taskQueue: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./workflow-process.ts", import.meta.url)), ADDRESS, taskQueue, db.url], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => { if (chunk.toString().includes("ready")) resolve(); });
    child.once("exit", (code) => reject(new Error(`worker exited ${code}`)));
  });
  return child;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("timed out");
}

describe("workflows", () => {
  it("survives a killed worker, joins duplicate starts and reports only what the database says", async () => {
    const t = harness(db);
    const { executionId, actionKey } = await t.queue();
    const taskQueue = queue();
    started.push(`execution:${actionKey}`);
    const first = await killableWorker(taskQueue);
    const handle = await startExecution(temporal.client, actionKey, taskQueue);
    const duplicate = await startExecution(temporal.client, actionKey, taskQueue);
    const { runId } = await handle.describe();
    expect((await duplicate.describe()).runId).toBe(runId);
    await until(async () => (await handle.fetchHistory()).events!.some((e) => e.activityTaskCompletedEventAttributes));
    first.kill("SIGKILL");
    await once(first, "exit");

    // The execution worker finishes while no workflow worker exists.
    await t.make().tick();
    expect((await t.row(executionId)).state).toBe("RECONCILED");
    expect((await handle.describe()).status.name).toBe("RUNNING");

    const second = await killableWorker(taskQueue);
    expect(await handle.result()).toMatchObject({ state: "RECONCILED", txHash: t.rpc.sent[0], denialCode: null });
    expect((await handle.describe()).runId).toBe(runId);
    // Delivery after completion does not start a second run.
    expect((await (await startExecution(temporal.client, actionKey, taskQueue)).describe()).runId).toBe(runId);
    expect(t.rpc.sent).toHaveLength(1);
    second.kill("SIGKILL");
  }, 90_000);

  it("fails for an action that was never queued", async () => {
    const taskQueue = queue();
    started.push("execution:missing");
    await withWorker(taskQueue, fixtureFunding("NATIVE").funding, async () => {
      const handle = await startExecution(temporal.client, "missing", taskQueue);
      await expect(handle.result()).rejects.toMatchObject({ cause: { cause: { type: "EXECUTION_NOT_FOUND" } } });
    });
  }, 60_000);

  it("resumes a deposit on a new worker and ends when the funding row is credited", async () => {
    const taskQueue = queue();
    const intentId = randomUUID();
    started.push(`funding:${intentId}`);
    const waiting = fixtureFunding("NATIVE", { stuck: true });
    const handle = await withWorker(taskQueue, waiting.funding, async () => {
      const running = await startFunding(temporal.client, intentId, taskQueue);
      await until(async () => waiting.calls.includes("confirmCredit"));
      return running;
    });
    const credited = fixtureFunding("NATIVE", { state: "DEST_SUBMITTED" });
    await withWorker(taskQueue, credited.funding, async () => {
      await handle.signal("nudge");
      expect(await handle.result()).toEqual({ outcome: "CREDITED", state: "CREDITED" });
    });
    expect(credited.calls).toContain("confirmCredit");
  }, 90_000);
});
