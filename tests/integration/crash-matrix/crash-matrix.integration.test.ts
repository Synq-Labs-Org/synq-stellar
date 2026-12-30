/**
 * The execution worker, killed with SIGKILL in its own process at each step and restarted. Real Postgres and Temporal
 * (own database and task queue), real processor and signing; the chain is the local fault-injection server in chain.ts.
 * In-process throw-and-resume and a killed *workflow* worker are covered by ../ledger/crash and ../workers.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createActivities } from "../../../workers/workflow/src/activities.ts";
import { connectClient, startExecution } from "../../../workers/workflow/src/client.ts";
import { createWorker } from "../../../workers/workflow/src/worker.ts";
import { CONTRACTS } from "../../../workers/execution/test/fixtures.ts";
import { harness, seededDatabase, type Db } from "../workers/support.ts";
import { CASES, HAPPY } from "./cases.ts";
import { serveChain, type Call } from "./chain.ts";
import { killAll, startWorker } from "./processes.ts";
import type { WorkerInit } from "./worker-process.ts";

const ADDRESS = process.env.SYNC_TEST_TEMPORAL_ADDRESS ?? "127.0.0.1:57239";
const TASK_QUEUE = `sync-test-crash-${randomUUID()}`;
let db: Db;
let temporal: Awaited<ReturnType<typeof connectClient>>;
let workflows: Awaited<ReturnType<typeof createWorker>>;
let running: Promise<void>;
const started: string[] = [];

beforeAll(async () => {
  db = await seededDatabase();
  // Committed state changes only: a rolled-back transaction leaves no row here either.
  await db.pool.query(`
    CREATE TABLE state_changes (seq bigserial PRIMARY KEY, execution_id uuid NOT NULL, state text NOT NULL);
    CREATE FUNCTION record_state_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO state_changes (execution_id, state) VALUES (NEW.id, NEW.state); RETURN NEW; END $$;
    CREATE TRIGGER executions_state_change AFTER UPDATE ON executions FOR EACH ROW
      WHEN (OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION record_state_change();`);
  temporal = await connectClient(ADDRESS);
  workflows = await createWorker({ address: ADDRESS, taskQueue: TASK_QUEUE, activities: createActivities({ pool: db.pool, funding: {} as never, now: () => 0 }) });
  running = workflows.worker.run();
}, 60_000);

beforeEach(async () => { await db.pool.query("DELETE FROM executions; DELETE FROM state_changes;"); });

afterAll(async () => {
  killAll();
  for (const workflowId of started) {
    await temporal.client.workflow.getHandle(workflowId).terminate("test cleanup").catch(() => {});
    await temporal.client.workflowService.deleteWorkflowExecution({ namespace: "default", workflowExecution: { workflowId } }).catch(() => {});
  }
  workflows.worker.shutdown();
  await running;
  await workflows.close();
  await temporal.close();
  await db.drop();
}, 60_000);

type Fault = WorkerInit["fault"];

async function scenario() {
  const t = harness(db);
  const calls: Call[] = [];
  const chain = { pending: false };
  const port = t.rpc.asPort();
  const start = (fault: Fault, maxTicks = 3) => startWorker(
    { databaseUrl: db.url, contracts: CONTRACTS, agentSecret: t.agent.secret(), sourceSecret: t.source.secret(), fault, maxTicks },
    (child) => serveChain(child, port, calls, () => chain.pending));
  const queued = await t.queue();
  const handle = await startExecution(temporal.client, queued.actionKey, TASK_QUEUE);
  started.push(`execution:${queued.actionKey}`);
  const row = () => t.row(queued.executionId);
  const changes = async () => (await db.pool.query("SELECT state FROM state_changes WHERE execution_id = $1 ORDER BY seq", [queued.executionId]))
    .rows.map((r: { state: string }) => r.state);
  const sends = () => calls.filter((c) => c.method === "sendTransaction");
  const unfinished = async () => !["RECONCILED", "FAILED"].includes((await row()).state);

  /** Restarts until the row is final, first letting a pending transaction land and then letting its window pass. */
  async function recover() {
    const first = start(null);
    const reports = [await first.done];
    if (await unfinished()) { chain.pending = false; reports.push(await start(null).done); }
    if (await unfinished()) { t.rpc.now += 600; t.rpc.ledger += 120; reports.push(await start(null).done); }
    return { firstPid: first.pid, signs: reports.reduce((n, r) => n + r.signs, 0) };
  }

  /** Exactly one final state, one workflow completion and at most one submission. */
  async function settledOnce(sent: 0 | 1) {
    const end = await row();
    expect(sends()).toHaveLength(sent);
    expect(t.rpc.included.size).toBe(sent);
    expect(t.rpc.usedNonces.size).toBe(sent);
    expect(end.state).toBe(sent ? "RECONCILED" : "FAILED");
    if (sent) expect(sends()[0]!.hash).toBe(end.tx_hash);
    // By hash, or by the unused nonce if the window closes between the worker's two checks.
    else expect(["EXPIRED_NOT_INCLUDED", "EXPIRED_NONCE_UNUSED"]).toContain(end.denial_code);
    const states = await changes();
    expect(new Set(states).size).toBe(states.length);
    expect(states.filter((s) => s === "RECONCILED" || s === "FAILED")).toHaveLength(1);
    // Wakes a waiting workflow; one that already saw the final state has completed and takes no signal.
    await handle.signal("nudge").catch((error: Error) => { if (error.name !== "WorkflowNotFoundError") throw error; });
    expect(await handle.result()).toMatchObject({ state: end.state, txHash: end.tx_hash });
    const events = (await handle.fetchHistory()).events!;
    expect(events.filter((e) => e.workflowExecutionCompletedEventAttributes)).toHaveLength(1);
    return states;
  }

  return { t, calls, chain, start, recover, row, changes, sends, settledOnce };
}

describe("one worker killed and restarted", () => {
  it.each(CASES)("$step", async (c) => {
    const s = await scenario();
    s.chain.pending = c.pending ?? false;
    const worker = s.start({ point: c.point, nth: 1 });
    await worker.atFault;
    expect(await worker.kill()).toBe("SIGKILL");
    const killed = await s.row();
    expect(killed.state).toBe(c.stateAtKill);
    expect(s.sends()).toHaveLength(c.sentAtKill);

    const restart = await s.recover();
    expect(await s.settledOnce(c.sent)).toEqual(c.path);
    const after = s.calls.filter((x) => x.pid === restart.firstPid);
    if (c.stateAtKill === "SUBMITTED") {
      // A send may have happened, so the restarted worker asks by hash first and never sends or signs.
      expect(after[0]).toMatchObject({ method: "getTransaction", hash: killed.tx_hash });
      expect(after.filter((x) => x.method === "sendTransaction")).toEqual([]);
      expect(restart.signs).toBe(0);
    }
    if (c.stateAtKill === "SIGNED_PERSISTED") {
      // Never marked as sent, so the stored bytes go out without a lookup and without signing again.
      expect(after[0]).toMatchObject({ method: "sendTransaction", hash: killed.tx_hash });
      expect(restart.signs).toBe(0);
    }
    if (c.stateAtKill === "CONFIRMED") expect(after).toEqual([]);
  }, 60_000);
});

/** Each state change is one commit. Kill on both sides of every one, so no boundary is left to choice. */
const COMMITS = HAPPY.length;
const BOUNDARIES = Array.from({ length: COMMITS }, (_, i) => i + 1)
  .flatMap((nth) => (["before_commit", "after_commit"] as const).map((point) => ({ point, nth, into: HAPPY[nth - 1]! })));

describe("killed on either side of every state change", () => {
  it("a clean run has exactly these commits", async () => {
    const s = await scenario();
    const report = await s.start(null).done;
    expect([report.seen.before_commit, report.seen.after_commit]).toEqual([COMMITS, COMMITS]);
    await s.settledOnce(1);
  }, 60_000);

  it.each(BOUNDARIES)("$point $into", async ({ point, nth }) => {
    const s = await scenario();
    const worker = s.start({ point, nth });
    await worker.atFault;
    await worker.kill();
    const states = await s.changes();
    expect(states).toEqual(HAPPY.slice(0, point === "after_commit" ? nth : nth - 1));
    // The one boundary after which nothing can ever be sent: marked SUBMITTED, killed before the call.
    const lost = states.at(-1) === "SUBMITTED" && s.sends().length === 0;
    expect(lost).toBe(point === "after_commit" && HAPPY[nth - 1] === "SUBMITTED");
    await s.recover();
    await s.settledOnce(lost ? 0 : 1);
  }, 60_000);
});

describe("two workers competing", () => {
  it.each(CASES)("one is killed $step while another runs", async (c) => {
    const s = await scenario();
    s.chain.pending = c.pending ?? false;
    const first = s.start({ point: c.point, nth: 1 });
    await first.atFault;
    // The second worker starts while the first still holds whatever it holds here.
    const second = s.start(null, 200);
    const survivor = second.done;
    await new Promise((done) => setTimeout(done, 500));
    await first.kill();
    s.chain.pending = false;
    await new Promise((done) => setTimeout(done, 500));
    if (c.sent === 0) { s.t.rpc.now += 600; s.t.rpc.ledger += 120; }
    await survivor;
    const states = await s.settledOnce(c.sent);
    // Which worker records UNKNOWN depends on timing; every other step is fixed.
    expect(states.filter((x) => x !== "UNKNOWN")).toEqual(c.path.filter((x) => x !== "UNKNOWN"));
  }, 90_000);

  it("both alive over several rows: each is signed, sent and finished once", async () => {
    const s = await scenario();
    const more = [await s.t.queue(), await s.t.queue()];
    const workers = [s.start(null, 100), s.start(null, 100)];
    const reports = await Promise.all(workers.map((w) => w.done));
    expect(s.sends()).toHaveLength(3);
    expect(new Set(s.sends().map((c) => c.hash)).size).toBe(3);
    expect(reports[0]!.signs + reports[1]!.signs).toBe(3);
    const { rows } = await db.pool.query("SELECT execution_id, array_agg(state ORDER BY seq) AS states FROM state_changes GROUP BY execution_id");
    expect(rows.map((r: { states: string[] }) => r.states)).toEqual([HAPPY, HAPPY, HAPPY]);
    for (const m of more) expect((await s.t.row(m.executionId)).state).toBe("RECONCILED");
  }, 90_000);
});
