/** A background service that stopped has to show, and recording that it works must never get in its way. */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate, passRecorder, readWorkerPasses, WORKER_SERVICES, type WorkerService } from "../../../packages/ledger/src/index.ts";
import { healthPort } from "../src/health.ts";
import type { Ports } from "../src/ports.ts";
import { call, createActor, createDatabase, healthy, testServer, type Actor } from "./support.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
let app: FastifyInstance;
let alice: Actor;

const withPasses = () => ({ ...healthy, services: healthPort(db.pool, {}).services!, feeAccount: healthPort(db.pool, {}).feeAccount! });
const record = async (service: WorkerService) => {
  passRecorder(db.pool, service, 5000, () => {})();
  await vi.waitFor(async () => expect((await readWorkerPasses(db.pool))[service].lastWorkedAt).not.toBeNull());
};
const age = (service: WorkerService, seconds: number) =>
  db.pool.query("UPDATE worker_passes SET finished_at = now() - make_interval(secs => $2) WHERE service = $1", [service, seconds]);
const health = async () => (await call(app, null, "GET", "/healthz")).json();
const capability = async (name: string) =>
  ((await call(app, alice, "GET", "/v1/capabilities")).json().capabilities as { capability: string }[]).find((c) => c.capability === name);

beforeAll(async () => {
  db = await createDatabase();
  app = await testServer(db.pool, { health: withPasses(), ports: { vault: {} as Ports["vault"] } });
  alice = await createActor(db.pool, "Alice");
});
afterAll(async () => { await app.close(); await db.drop(); });
afterEach(async () => {
  await db.pool.query("DELETE FROM worker_passes");
  // Health keeps an answer for a second.
  await new Promise((done) => setTimeout(done, 1100));
});

describe("a background service that stopped", () => {
  it("reads as not running where it never ran, without an error", async () => {
    const answer = await health();
    expect(answer.status).toBe("OK");
    expect(answer.services).toEqual(Object.fromEntries(WORKER_SERVICES.filter((s) => s !== "marketFacts" && s !== "watcher").map((s) => [s, "NOT_RUNNING"])));
    expect(answer.feeAccount).toBe("NOT_CONFIGURED");
    expect(await capability("vault")).toEqual({ capability: "vault", status: "ENABLED", working: false, lastWorkedAt: null });
  });

  it("shows as running after a pass, and as stopped once it has been silent too long", async () => {
    await record("withdrawals");
    expect((await health()).services.withdrawals).toBe("RUNNING");
    expect(await capability("vault")).toMatchObject({ working: true, lastWorkedAt: expect.any(String) });
    await age("withdrawals", 3600);
    await new Promise((done) => setTimeout(done, 1100));
    expect((await health()).services.withdrawals).toBe("NOT_RUNNING");
    expect(await capability("vault")).toMatchObject({ status: "ENABLED", working: false, lastWorkedAt: expect.any(String) });
  });

  it("leaves a capability that needs no background service as it was", async () => {
    expect(await capability("conversation")).toEqual({ capability: "conversation", status: "ENABLED" });
  });

  it("tells a stranger states only", async () => {
    await record("tasks");
    expect(Object.keys(await health()).sort()).toEqual(["checks", "feeAccount", "services", "status"]);
  });

  it("allows a slow service a longer silence", async () => {
    passRecorder(db.pool, "invoices", 600_000, () => {})();
    await vi.waitFor(async () => expect((await readWorkerPasses(db.pool)).invoices.running).toBe(true));
    await age("invoices", 1500);
    expect((await readWorkerPasses(db.pool)).invoices.running).toBe(true);
    await age("invoices", 1900);
    expect((await readWorkerPasses(db.pool)).invoices.running).toBe(false);
  });
});

describe("recording a pass", () => {
  it("returns at once, and only logs when the row cannot be written", async () => {
    const gone = new pg.Pool({ connectionString: "postgres://nobody:x@127.0.0.1:1/none" });
    const lines: string[] = [];
    expect(passRecorder(gone, "withdrawals", 5000, (line) => lines.push(line))()).toBeUndefined();
    expect(lines).toEqual([]);
    await vi.waitFor(() => expect(lines).toEqual(["could not record a finished pass service=withdrawals"]));
    await gone.end();
    expect(() => passRecorder(gone, "withdrawals", 5000, (line) => lines.push(line))()).not.toThrow();
  });

  it("does not wait for a row another connection holds", async () => {
    await record("agent");
    const holder = await db.pool.connect();
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM worker_passes WHERE service = 'agent' FOR UPDATE");
    const before = Date.now();
    const passed = passRecorder(db.pool, "agent", 1000, () => {});
    passed();
    passed();
    expect(Date.now() - before).toBeLessThan(100);
    await holder.query("ROLLBACK");
    holder.release();
  });
});

describe("each worker process", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const key = () => Keypair.random().secret();
  const name = `sync_worker_test_${randomBytes(6).toString("hex")}`;
  const url = new URL(process.env.SYNC_TEST_DATABASE_URL!);
  const admin = new pg.Client({ connectionString: url.toString() });
  url.pathname = `/${name}`;
  let whole: pg.Pool;

  // A worker needs every table, as an installation has them.
  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    whole = new pg.Pool({ connectionString: url.toString() });
    await migrate(whole);
  }, 60_000);
  afterAll(async () => {
    await whole.end();
    // Closed connections take a moment to leave the server; a forced drop would cut one that is still leaving.
    await vi.waitFor(async () => {
      expect((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name])).rowCount).toBe(0);
    }, 5_000).catch(() => {});
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  });

  it.each([
    ["workers/redemption/src/main.ts", "withdrawals", { REDEMPTION_SECRET_KEY: key() }],
    ["workers/asset-groups/src/main.ts", "groupWithdrawals", { ASSET_WITHDRAWAL_SECRET_KEY: key() }],
    ["workers/arrivals/src/main.ts", "otherChainPayments", { ARRIVAL_RELAYER_SECRET_KEY: key() }],
    ["workers/invoices/src/main.ts", "invoices", {}],
    ["workers/workflow/src/asset-main.ts", "groupAgent", { ASSET_AGENT_SECRET_KEY: key(), ASSET_AGENT_SOURCE_SECRET_KEY: key() }],
    ["workers/execution/src/main.ts", "agent", { AGENT_SECRET_KEY: key(), EXECUTION_SOURCE_SECRET_KEY: key() }],
    // Needs the local Temporal server, on a queue of its own.
    ["workers/workflow/src/main.ts", "tasks", {
      RELAYER_SECRET_KEY: key(), TEMPORAL_ADDRESS: process.env.SYNC_TEST_TEMPORAL_ADDRESS ?? "127.0.0.1:57239", TEMPORAL_TASK_QUEUE: name,
    }],
  ] as [string, WorkerService, Record<string, string>][])("%s records its pass", async (entry, service, env) => {
    let output = "";
    // Nothing is listening at the node's address: an empty database needs nothing from it.
    const child = spawn(process.execPath, [entry], {
      cwd: root,
      env: { ...process.env, ...env, DATABASE_URL: url.toString(), STELLAR_RPC_URL: "https://127.0.0.1:9", STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015" },
    });
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    try {
      await vi.waitFor(async () => expect([output, (await readWorkerPasses(whole))[service].running]).toEqual([output, true]), { timeout: 30_000, interval: 200 });
    } finally {
      child.kill("SIGKILL");
    }
  }, 40_000);
});
