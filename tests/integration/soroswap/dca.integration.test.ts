/** Real Postgres and Temporal; the chain and mandate are LOCAL_UNIT stand-ins (fixture-ports.ts). */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectClient } from "../../../workers/workflow/src/client.ts";
import {
  DCA_KIND, createPipelineExecutor, createSchedule, planNext, readSchedule, readSlots, runSlot, slotActionKey, startDca, type DcaDeps, type DcaSchedule, type MandateView,
} from "../../../packages/dca/src/index.ts";
import { createExecutionStore } from "../../../packages/ledger/src/index.ts";
import { fixturePorts, prepareFixtureChain } from "./fixture-ports.ts";
import { setMandate } from "./mandate.ts";
import { ADDRESS, GROUP, NETWORK_ID, seeded, startWorker, taskQueue, until, type Child } from "./support.ts";

const HASH = "a".repeat(64);
const VENUE = "CVENUE_FIXTURE";
const mandate: MandateView = { hash: HASH, epoch: 1, paused: false, agentRevoked: false, expiresAt: 4_000_000_000, maxAction: 100n, pools: [VENUE] };

let db: Awaited<ReturnType<typeof seeded>>;
let temporal: Awaited<ReturnType<typeof connectClient>>;
const children: Child[] = [];
const workflows: string[] = [];

beforeAll(async () => {
  db = await seeded();
  await prepareFixtureChain(db.pool);
  temporal = await connectClient(ADDRESS);
});
beforeEach(() => setMandate(db.pool, mandate));
afterAll(async () => {
  for (const c of children) c.process.kill("SIGKILL");
  for (const workflowId of workflows) {
    await temporal.client.workflow.getHandle(workflowId).terminate("test cleanup").catch(() => {});
    await temporal.client.workflowService.deleteWorkflowExecution({ namespace: "default", workflowExecution: { workflowId } }).catch(() => {});
  }
  await temporal.close();
  await db.drop();
});

async function schedule(over: Partial<DcaSchedule> = {}): Promise<DcaSchedule> {
  const s: DcaSchedule = {
    id: randomUUID(), groupId: GROUP, networkId: NETWORK_ID, vault: "CVAULT_FIXTURE", venue: VENUE, mandateHash: HASH, epoch: 1,
    startAt: 1000, periodSecs: 100, windowSecs: 60, slots: 5, amountPerSlot: 10n, budget: 50n, maxSlippageBps: 50, maxImpactBps: 100,
    ...over,
  };
  await createSchedule(db.pool, s);
  return s;
}
const at = (now: number): DcaDeps => ({ pool: db.pool, ports: fixturePorts(db.pool), now: () => now });
const sends = async (s: DcaSchedule) =>
  (await db.pool.query<{ action_key: string }>("SELECT action_key FROM fixture_sends WHERE action_key LIKE $1", [`%:${s.id}:%`])).rows;

describe("dca slots", () => {
  it("fills a slot once however often it is run", async () => {
    const s = await schedule();
    const results = await Promise.all([1, 2, 3].map(() => runSlot(at(1010), s.id, 0)));
    expect(results.every((r) => r.settled && r.state === "FILLED")).toBe(true);
    await runSlot(at(1020), s.id, 0);
    expect(await sends(s)).toEqual([{ action_key: slotActionKey(s, 0) }]);
  });

  it("does not catch up after downtime", async () => {
    const s = await schedule();
    // Down for periods 0, 1 and 2; back inside period 3.
    const next = await planNext(at(1310), s.id);
    expect(next).toMatchObject({ done: false, slot: 3 });
    await runSlot(at(1310), s.id, 3);
    expect((await readSlots(db.pool, s.id)).map((r) => [r.slot, r.state, r.reason])).toEqual(
      [[0, "SKIPPED", "MISSED"], [1, "SKIPPED", "MISSED"], [2, "SKIPPED", "MISSED"], [3, "FILLED", null]]);
    // Back after the window of period 4 has closed: nothing left to buy.
    expect(await planNext(at(1470), s.id)).toMatchObject({ done: true, status: "COMPLETED" });
    expect(await sends(s)).toHaveLength(1);
  });

  it("stops at the budget", async () => {
    const s = await schedule({ budget: 25n });
    await runSlot(at(1000), s.id, 0);
    await runSlot(at(1100), s.id, 1);
    expect(await planNext(at(1200), s.id)).toMatchObject({ done: true, reason: "BUDGET_EXHAUSTED" });
    expect(await runSlot(at(1200), s.id, 2)).toMatchObject({ state: "SKIPPED", reason: "BUDGET_EXHAUSTED" });
    expect(await sends(s)).toHaveLength(2);
  });

  it("cancels when the mandate changes and never buys again", async () => {
    for (const [change, reason] of [
      [{ hash: "b".repeat(64) }, "MANDATE_CHANGED"], [{ epoch: 2 }, "MANDATE_CHANGED"], [{ paused: true }, "MANDATE_PAUSED"],
      [{ agentRevoked: true }, "AGENT_REVOKED"], [{ expiresAt: 900 }, "MANDATE_EXPIRED"], [{ pools: [] }, "VENUE_NOT_ALLOWED"],
      [{ maxAction: 9n }, "OVER_MAX_ACTION"],
    ] as const) {
      await setMandate(db.pool, mandate);
      const s = await schedule();
      await setMandate(db.pool, { ...mandate, ...change });
      expect(await runSlot(at(1010), s.id, 0)).toMatchObject({ state: "SKIPPED", reason });
      expect(await readSchedule(db.pool, s.id)).toMatchObject({ status: "CANCELLED", reason });
      // Restoring the old mandate does not revive the schedule.
      await setMandate(db.pool, mandate);
      expect(await runSlot(at(1110), s.id, 1)).toMatchObject({ state: "SKIPPED" });
      expect(await sends(s)).toHaveLength(0);
    }
  });

  it("abandons a claimed but unsent order when the mandate changed before the retry", async () => {
    const s = await schedule();
    const dies = { ...at(1010), checkpoint: () => { throw new Error("crash"); } };
    await expect(runSlot(dies, s.id, 0)).rejects.toThrow("crash");
    await setMandate(db.pool, { ...mandate, epoch: 2 });
    expect(await runSlot(at(1020), s.id, 0)).toMatchObject({ state: "SKIPPED", reason: "MANDATE_CHANGED" });
    expect(await sends(s)).toHaveLength(0);
  });

  it("withdraws a queued but never sent transaction after a mandate change, without touching the network", async () => {
    const s = await schedule();
    const offline = { network: { passphrase: "unused" }, rpc: async () => { throw new Error("no network in this test"); } } as never;
    const executor = createPipelineExecutor({
      pool: db.pool, client: offline, envelopeSigner: { publicKey: "GFIXTURE", signEnvelope: async () => { throw new Error("no signing"); } },
      request: () => ({ call: { contract: VENUE, fn: "enter", args: [] }, auth: [] }), measure: async () => null, maxFeeStroops: 1n,
      now: () => 1010,
    });
    // The worker died after the pipeline opened its row and before it signed.
    await createExecutionStore(db.pool).open({ actionKey: slotActionKey(s, 0), kind: DCA_KIND, groupId: GROUP, expected: {} });
    const dies = { ...at(1010), checkpoint: () => { throw new Error("crash"); } };
    await expect(runSlot(dies, s.id, 0)).rejects.toThrow("crash");
    await setMandate(db.pool, { ...mandate, epoch: 2 });
    const ports = { ...fixturePorts(db.pool), find: executor.find, drop: executor.drop, submit: executor.submit };
    expect(await runSlot({ ...at(1020), ports }, s.id, 0)).toMatchObject({ settled: true, state: "FAILED" });
    const { rows } = await db.pool.query("SELECT state, denial_code FROM executions WHERE action_key = $1", [slotActionKey(s, 0)]);
    expect(rows).toEqual([{ state: "REJECTED", denial_code: "MANDATE_CHANGED" }]);
  });

  it("refuses a second schedule under the same id", async () => {
    const s = await schedule();
    await expect(createSchedule(db.pool, { ...s, budget: 60n })).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
  });
});

describe("dca workflow", () => {
  it("restarts twice in one slot, once between submit and record: one action key, one send", async () => {
    const now = Math.floor(Date.now() / 1000);
    const s = await schedule({ startAt: now, periodSecs: 3600, windowSecs: 600, slots: 1 });
    const queue = taskQueue();
    workflows.push(`dca:${s.id}`);
    // First worker dies right after the send, before anything is recorded.
    const first = await startWorker(queue, db.url, "fixture", "after_send");
    children.push(first);
    const handle = await startDca(temporal.client, s.id, queue);
    await startDca(temporal.client, s.id, queue);
    expect(await first.exited).toBe("SIGKILL");
    expect((await readSlots(db.pool, s.id)).map((r) => r.state)).toEqual(["CLAIMED"]);
    // Second dies after it has seen the fill, before the slot row is updated.
    const second = await startWorker(queue, db.url, "fixture", "after_submit");
    children.push(second);
    expect(await second.exited).toBe("SIGKILL");
    expect((await readSlots(db.pool, s.id)).map((r) => r.state)).toEqual(["CLAIMED"]);
    const third = await startWorker(queue, db.url, "fixture", "none");
    children.push(third);
    expect(await handle.result()).toMatchObject({ status: "COMPLETED" });
    expect((await readSlots(db.pool, s.id)).map((r) => [r.slot, r.state, r.actionKey])).toEqual([[0, "FILLED", slotActionKey(s, 0)]]);
    expect(await sends(s)).toEqual([{ action_key: slotActionKey(s, 0) }]);
    third.process.kill("SIGKILL");
    await until(async () => third.process.exitCode !== null || third.process.signalCode !== null);
  }, 120_000);
});
