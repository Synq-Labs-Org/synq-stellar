/**
 * FAULT INJECTION. Real Temporal, workers and Postgres through an outage; fixture chain behind the local fault servers.
 * Own task queue and random workflow ids on the shared server.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFunding } from "../../../packages/funding/src/index.ts";
import { createActivities } from "../../../workers/workflow/src/activities.ts";
import { connectClient, startExecution, startFunding } from "../../../workers/workflow/src/client.ts";
import { createWorker } from "../../../workers/workflow/src/worker.ts";
import { database, Fixture, NOW, readyDeposit } from "../../integration/funding/support.ts";
import { harness, seededDatabase } from "../../integration/workers/support.ts";
import { faultAttestation } from "./fault-attestation.ts";
import { faultRpc } from "./fault-rpc.ts";

const ADDRESS = process.env.SYNC_TEST_TEMPORAL_ADDRESS ?? "127.0.0.1:57239";
let temporal: Awaited<ReturnType<typeof connectClient>>;
const started: string[] = [];

beforeAll(async () => { temporal = await connectClient(ADDRESS); });
afterAll(async () => {
  for (const workflowId of started) {
    await temporal.client.workflow.getHandle(workflowId).terminate("test cleanup").catch(() => {});
    await temporal.client.workflowService.deleteWorkflowExecution({ namespace: "default", workflowExecution: { workflowId } }).catch(() => {});
  }
  await temporal.close();
});

const until = async (check: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("timed out");
};

describe("workflows through an outage", () => {
  it("keeps an uncertain execution open and reports it once it is settled", async () => {
    const db = await seededDatabase();
    const t = harness(db);
    const server = await faultRpc(t.rpc.asPort());
    const processor = t.make({ client: server.client() });
    const { executionId, actionKey } = await t.queue();
    started.push(`execution:${actionKey}`);
    server.state.fault = (c) => (c.method === "sendTransaction" ? "hang-after" : undefined);
    await processor.process(executionId);
    server.state.fault = () => "429";
    const taskQueue = `sync-test-${randomUUID()}`;
    const funding = createFunding(db.pool, new Fixture().ports());
    const { worker, close } = await createWorker({ address: ADDRESS, taskQueue, activities: createActivities({ pool: db.pool, funding, now: () => NOW }) });
    try {
      await worker.runUntil(async () => {
        const handle = await startExecution(temporal.client, actionKey, taskQueue);
        await processor.tick();
        await until(async () => (await handle.fetchHistory()).events!.some((e) => e.activityTaskCompletedEventAttributes));
        expect((await handle.describe()).status.name).toBe("RUNNING");
        expect((await t.row(executionId)).state).toBe("UNKNOWN");
        server.heal();
        await processor.tick();
        await handle.signal("nudge");
        expect(await handle.result()).toMatchObject({ state: "RECONCILED", denialCode: null });
      });
      expect(server.sends()).toBe(1);
    } finally {
      await close();
      await server.close();
      await db.drop();
    }
  }, 90_000);

  it("waits through an attestation outage and credits once", async () => {
    const db = await database();
    const chain = new Fixture();
    const iris = await faultAttestation();
    iris.state.fault = "500";
    const funding = createFunding(db.pool, { ...chain.ports(), attestations: iris.client });
    const { intent } = await readyDeposit(db, chain, "CCTP");
    const sourceTx = `0x${randomBytes(32).toString("hex")}`;
    const m = chain.burnLanded(sourceTx, intent);
    await funding.recordSourceTx(intent.id, sourceTx);
    const taskQueue = `sync-test-${randomUUID()}`;
    started.push(`funding:${intent.id}`);
    const { worker, close } = await createWorker({ address: ADDRESS, taskQueue, activities: createActivities({ pool: db.pool, funding, now: () => NOW }) });
    try {
      await worker.runUntil(async () => {
        const handle = await startFunding(temporal.client, intent.id, taskQueue);
        await until(() => iris.state.requests >= 2);
        expect((await handle.describe()).status.name).toBe("RUNNING");
        expect((await funding.store.get(intent.id)).state).toBe("ATTESTING");
        expect(chain.executed).toEqual([]);
        iris.state.reply = () => ({ body: { messages: [{ message: m.attested, attestation: "0x01", status: "complete" }] } });
        delete iris.state.fault;
        await handle.signal("nudge");
        expect(await handle.result()).toMatchObject({ outcome: "CREDITED" });
      });
      expect(chain.executed.map((a) => a.fn)).toEqual(["mint_and_forward", "finalize"]);
    } finally {
      await close();
      await iris.close();
      await db.drop();
    }
  }, 90_000);
});
