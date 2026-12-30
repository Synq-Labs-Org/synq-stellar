/**
 * The real workers and entry points with planted secrets, and FAULT INJECTION providers that fail while holding them.
 * Searches process output, worker log lines and what Temporal records about a failure.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Keypair } from "../../../packages/chain-stellar/test/fixtures.ts";
import { TransactionBuilder } from "../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { connectClient, startFunding } from "../../../workers/workflow/src/client.ts";
import { database, Fixture, readyDeposit } from "../../integration/funding/support.ts";
import { harness, seededDatabase } from "../../integration/workers/support.ts";
import { faultRpc } from "../outage/fault-rpc.ts";
import { faultServer } from "../outage/fault-server.ts";
import { capture, leaked, marker, start } from "./capture.ts";
import { storedBytes, watchStoredBytes } from "./stored-bytes.ts";

const ADDRESS = process.env.SYNC_TEST_TEMPORAL_ADDRESS ?? "127.0.0.1:57239";
const source = (path: string) => new URL(`../../../${path}`, import.meta.url);
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let temporal: Awaited<ReturnType<typeof connectClient>>;
const started: string[] = [];

beforeAll(async () => {
  db = await temporaryDatabase();
  temporal = await connectClient(ADDRESS);
}, 60_000);
afterAll(async () => {
  for (const workflowId of started) {
    await temporal.client.workflow.getHandle(workflowId).terminate("test cleanup").catch(() => {});
    await temporal.client.workflowService.deleteWorkflowExecution({ namespace: "default", workflowExecution: { workflowId } }).catch(() => {});
  }
  await temporal.close();
  await db.drop();
}, 60_000);

describe("execution worker", () => {
  it("logs no key, signed transaction or signature while the RPC fails", async () => {
    const own = await seededDatabase();
    await watchStoredBytes(own.pool);
    const t = harness(own);
    const server = await faultRpc(t.rpc.asPort());
    const out = capture();
    try {
      const processor = t.make({ client: server.client(), log: (line) => out.lines.push(line) });
      const first = await t.queue();
      const second = await t.queue();
      server.state.fault = (c) => (c.method === "sendTransaction" ? "reset-after" : c.method === "getTransaction" ? "garbage" : undefined);
      await processor.tick();
      await processor.tick();
      server.heal();
      server.state.fault = (c) => (c.method === "simulateTransaction" ? "500" : undefined);
      await processor.tick();
      server.heal();
      await processor.tick();
      await processor.tick();
      const planted: [string, string][] = [["agent secret", t.agent.secret()], ["source secret", t.source.secret()], ["database url", own.url]];
      planted.push(["signed bytes key", process.env.SIGNED_BYTES_KEYS!.split(":")[1]!]);
      const rows = await storedBytes(own.pool);
      expect(rows.map((r) => r.executionId).sort()).toEqual([first.executionId, second.executionId].sort());
      for (const { stored, signedXdr } of rows) {
        const tx = TransactionBuilder.fromXdr(signedXdr, "Test SDF Network ; September 2015");
        planted.push(["signed transaction", signedXdr], ["stored transaction", stored], ["envelope signature", Buffer.from(tx.signatures[0]!.toXdr()).toString("base64").slice(8, 80)]);
      }
      expect(out.lines.length).toBeGreaterThan(0);
      expect(leaked(out.text(), planted)).toEqual([]);
    } finally {
      out.restore();
      await server.close();
      await own.drop();
    }
  }, 60_000);
});

describe("entry points that fail to start", () => {
  const secretKey = () => Keypair.random().secret();
  const bad = () => `SNOTAKEY${randomBytes(12).toString("hex").toUpperCase()}`;
  const password = marker("dbpassword");
  const rpcKey = marker("rpckey");
  const badDatabase = (() => { const url = new URL(process.env.SYNC_TEST_DATABASE_URL!); url.password = password; return url.toString(); })();
  const signedBytesKey = randomBytes(32).toString("base64");
  // Without a key for stored transactions every entry point stops there, before the failures meant here.
  const chainEnv = { SIGNED_BYTES_KEYS: `test:${signedBytesKey}`, STELLAR_RPC_URL: `http://localhost:9/${rpcKey}`, STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015", DATABASE_URL: badDatabase };

  const cases = (): [string, string, Record<string, string>][] => {
    const [a, b] = [bad(), secretKey()];
    return [
      ["execution, bad key", "workers/execution/src/main.ts", { ...chainEnv, REGISTRY_MANIFEST_PATH: "/nonexistent", AGENT_SECRET_KEY: a, EXECUTION_SOURCE_SECRET_KEY: b }],
      ["execution, no deployment", "workers/execution/src/main.ts", { ...chainEnv, REGISTRY_MANIFEST_PATH: "/nonexistent", AGENT_SECRET_KEY: b, EXECUTION_SOURCE_SECRET_KEY: b }],
      ["workflow, bad key", "workers/workflow/src/main.ts", { ...chainEnv, TEMPORAL_ADDRESS: "127.0.0.1:9", RELAYER_SECRET_KEY: a, DEPOSIT_RECEIVER_WASM_HASH: "a".repeat(64) }],
      ["workflow, no Temporal", "workers/workflow/src/main.ts", { ...chainEnv, TEMPORAL_ADDRESS: "127.0.0.1:9", RELAYER_SECRET_KEY: b, DEPOSIT_RECEIVER_WASM_HASH: "a".repeat(64) }],
      ["api, bad sponsor key", "apps/api/src/main.ts", { ...chainEnv, PUBLIC_ORIGIN: "http://localhost:5173", SPONSOR_SECRET_KEY: a }],
    ];
  };

  it("prints no key, password or URL credential", async () => {
    for (const [name, script, env] of cases()) {
      const run = start(source(script), env);
      const timer = setTimeout(() => run.child.kill("SIGKILL"), 20_000);
      await run.exited;
      clearTimeout(timer);
      expect(run.output().length, name).toBeGreaterThan(0);
      const planted = Object.entries(env).filter(([k]) => k.includes("SECRET"));
      expect(leaked(run.output(), [...planted, ["database password", password], ["rpc key", rpcKey], ["signed bytes key", signedBytesKey]]), name).toEqual([]);
    }
  }, 120_000);

  it("a running API prints no sponsor key or database password", async () => {
    for (const url of [db.url.replace(/:[^:@/]*@/, `:${password}@`), db.url]) {
      const sponsor = secretKey();
      const run = start(source("apps/api/src/main.ts"), { SIGNED_BYTES_KEYS: chainEnv.SIGNED_BYTES_KEYS, DATABASE_URL: url, PUBLIC_ORIGIN: "http://localhost:5173", SPONSOR_SECRET_KEY: sponsor, PORT: "0", STELLAR_RPC_URL: `http://localhost:9/${rpcKey}` });
      try {
        const [, port] = await run.waitFor(/Server listening at http:\/\/127\.0\.0\.1:(\d+)/);
        const base = `http://127.0.0.1:${port}`;
        const token = marker("sessiontoken");
        await fetch(`${base}/healthz`);
        await fetch(`${base}/v1/groups`, { headers: { cookie: `sync_session=${token}` } });
        await fetch(`${base}/v1/auth/challenge`, { method: "POST", headers: { origin: "http://localhost:5173", "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify({ purpose: "REGISTER", displayName: marker("name") }) });
        expect(leaked(run.output(), [["sponsor secret", sponsor], ["database password", password], ["session token", token], ["rpc key", rpcKey], ["signed bytes key", signedBytesKey]])).toEqual([]);
      } finally {
        run.child.kill("SIGKILL");
        await run.exited;
      }
    }
  }, 90_000);
});

describe("workflow worker when a provider fails", () => {
  it("records and prints nothing from the provider's URL or reply", async () => {
    const own = await database();
    const chain = new Fixture();
    const { funding, intent } = await readyDeposit(own, chain, "CCTP");
    await funding.recordSourceTx(intent.id, `0x${randomBytes(32).toString("hex")}`);
    const urlKey = marker("arcUrlKey");
    const reply = marker("providerReply");
    // FAULT INJECTION source-chain RPC: every call is refused with a message of its choosing.
    const arc = await faultServer(async (_req, body) => ({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id, error: { code: -32000, message: reply } }) }), () => undefined);
    const taskQueue = `sync-test-${randomUUID()}`;
    const run = start(new URL("./funding-process.ts", import.meta.url), {}, [ADDRESS, taskQueue, own.url, `${arc.url}/v2/${urlKey}`]);
    try {
      await run.waitFor(/ready/);
      started.push(`funding:${intent.id}`);
      const handle = await startFunding(temporal.client, intent.id, taskQueue);
      let record = "";
      for (let i = 0; i < 300 && !record; i++) {
        const failure = (await handle.describe()).raw.pendingActivities?.[0]?.lastFailure;
        if (failure) record = JSON.stringify(failure);
        else await new Promise((done) => setTimeout(done, 100));
      }
      expect(record).not.toBe("");
      const planted: [string, string][] = [["provider URL key", urlKey], ["provider reply", reply]];
      expect.soft(leaked(record, planted), "Temporal failure record").toEqual([]);
      expect.soft(leaked(run.output(), planted), "worker output").toEqual([]);
    } finally {
      run.child.kill("SIGKILL");
      await run.exited;
      await arc.close();
      await own.drop();
    }
  }, 90_000);
});
