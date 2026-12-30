/**
 * FAULT INJECTION. The shared Temporal server stays up; the worker or client under test reaches it through its own proxy,
 * which is cut. Own task queue and random workflow ids.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFunding } from "../../../packages/funding/src/index.ts";
import { createActivities } from "../../../workers/workflow/src/activities.ts";
import { connectClient, startFunding } from "../../../workers/workflow/src/client.ts";
import { dispatchWork } from "../../../workers/workflow/src/dispatch.ts";
import { createWorker } from "../../../workers/workflow/src/worker.ts";
import { database, Fixture, NOW, readyDeposit } from "../../integration/funding/support.ts";
import { faultAttestation } from "./fault-attestation.ts";
import { tcpProxy } from "./tcp-proxy.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 90_000 });

const ADDRESS = process.env.SYNC_TEST_TEMPORAL_ADDRESS ?? "127.0.0.1:57239";
let proxy: Awaited<ReturnType<typeof tcpProxy>>;
/** Not through the proxy: the test's own view of the server. */
let direct: Awaited<ReturnType<typeof connectClient>>;
const started: string[] = [];

beforeAll(async () => {
  proxy = await tcpProxy(Number(ADDRESS.split(":")[1]));
  direct = await connectClient(ADDRESS);
});
afterAll(async () => {
  for (const workflowId of started) {
    await direct.client.workflow.getHandle(workflowId).terminate("test cleanup").catch(() => {});
    await direct.client.workflowService.deleteWorkflowExecution({ namespace: "default", workflowExecution: { workflowId } }).catch(() => {});
  }
  await direct.close();
  await proxy.close();
});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (check: () => boolean) => {
  for (let i = 0; i < 300 && !check(); i++) await pause(100);
  expect(check()).toBe(true);
};

async function deposit() {
  const db = await database();
  const chain = new Fixture();
  const iris = await faultAttestation();
  const funding = createFunding(db.pool, { ...chain.ports(), attestations: iris.client });
  const { intent } = await readyDeposit(db, chain, "CCTP");
  const sourceTx = `0x${randomBytes(32).toString("hex")}`;
  const landed = chain.burnLanded(sourceTx, intent);
  await funding.recordSourceTx(intent.id, sourceTx);
  started.push(`funding:${intent.id}`);
  const answer = () => { iris.state.reply = () => ({ body: { messages: [{ message: landed.attested, attestation: "0x01", status: "complete" }] } }); delete iris.state.fault; };
  return { db, chain, iris, funding, intent, answer };
}

describe("Temporal outage", () => {
  it("keeps queued work until it can be started, then starts it once", async () => {
    const d = await deposit();
    d.answer();
    const through = await connectClient(`127.0.0.1:${proxy.port}`);
    const taskQueue = `sync-test-${randomUUID()}`;
    const starters = { funding: (id: string) => startFunding(through.client, id, taskQueue), execution: async () => {} };
    const waiting = async () => (await d.db.pool.query("SELECT count(*)::int AS n FROM work_outbox WHERE started_at IS NULL")).rows[0].n;
    try {
      await d.db.pool.query("INSERT INTO work_outbox (kind, key) VALUES ('FUNDING', $1) ON CONFLICT DO NOTHING", [d.intent.id]);
      proxy.cut();
      expect(await dispatchWork(d.db.pool, starters)).toBe(0);
      expect(await waiting()).toBeGreaterThan(0);
      proxy.restore();
      let count = 0;
      for (let i = 0; i < 100 && (await waiting()) > 0; i++) {
        count += await dispatchWork(d.db.pool, starters);
        await pause(200);
      }
      expect(count).toBe(1);
      expect(await dispatchWork(d.db.pool, starters)).toBe(0);
    } finally {
      proxy.restore();
      await through.close();
      await d.iris.close();
      await d.db.drop();
    }
  });

  it("finishes a workflow whose worker lost the server, crediting once", async () => {
    const d = await deposit();
    d.iris.state.fault = "500";
    const taskQueue = `sync-test-${randomUUID()}`;
    const { worker, close } = await createWorker({
      address: `127.0.0.1:${proxy.port}`, taskQueue, activities: createActivities({ pool: d.db.pool, funding: d.funding, now: () => NOW }),
    });
    try {
      await worker.runUntil(async () => {
        const handle = await startFunding(direct.client, d.intent.id, taskQueue);
        await until(() => d.iris.state.requests >= 2);
        proxy.cut();
        d.answer();
        await pause(5000);
        expect((await handle.describe()).status.name).toBe("RUNNING");
        proxy.restore();
        await handle.signal("nudge");
        expect(await handle.result()).toMatchObject({ outcome: "CREDITED" });
      });
      expect(d.chain.executed.map((a) => a.fn)).toEqual(["mint_and_forward", "finalize"]);
    } finally {
      proxy.restore();
      await close();
      await d.iris.close();
      await d.db.drop();
    }
  });
});
