/** FAULT INJECTION. The shared Postgres stays up; each process under test reaches it through its own proxy, which is cut. */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import { createPool } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { LocalChain } from "../../integration/identity-api/local-chain.ts";
import { signUp, startServer } from "../../integration/identity-api/support.ts";
import { tcpProxy } from "./tcp-proxy.ts";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let proxy: Awaited<ReturnType<typeof tcpProxy>>;
let proxied: string;

beforeAll(async () => {
  db = await temporaryDatabase();
  const url = new URL(db.url);
  proxy = await tcpProxy(Number(url.port));
  url.hostname = "127.0.0.1";
  url.port = String(proxy.port);
  proxied = url.href;
});
afterAll(async () => {
  await proxy.close();
  await db.drop();
});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A process of the test's own, with its output kept in memory and never printed. */
function start(script: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], { env: { PATH: process.env.PATH!, ...env } });
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  const exit = new Promise<number | null>((done) => child.on("exit", done));
  return {
    child, exit,
    async saw(text: string) {
      for (let i = 0; i < 300 && !output.includes(text) && child.exitCode === null; i++) await pause(100);
      return output.includes(text);
    },
  };
}

describe("database outage", () => {
  it("refuses requests without details and applies a retried change once", async () => {
    const pool = createPool(proxied);
    pool.on("error", () => {});
    const { app, http } = await startServer(pool, new LocalChain());
    try {
      const owner = await signUp(http, "outage owner");
      const retry = { "idempotency-key": "outage-create-group-0001" };
      proxy.cut();
      const during = await http(owner.cookie, "POST", "/v1/groups", { name: "made once" }, retry);
      expect(during.status).toBeGreaterThanOrEqual(500);
      expect(Object.keys(during.body.error).sort()).toEqual(["code", "requestId"]);
      proxy.restore();
      const after = await http(owner.cookie, "POST", "/v1/groups", { name: "made once" }, retry);
      expect(after.status).toBe(200);
      expect((await http(owner.cookie, "POST", "/v1/groups", { name: "made once" }, retry)).body.id).toBe(after.body.id);
      expect((await db.pool.query("SELECT count(*)::int AS n FROM groups")).rows[0].n).toBe(1);
    } finally {
      proxy.restore();
      await app.close();
      await pool.end();
    }
  });

  it("does not kill the execution worker", async () => {
    const worker = start("../../../workers/execution/src/main.ts", {
      DATABASE_URL: proxied, STELLAR_RPC_URL: "http://localhost:9", STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      SIGNED_BYTES_KEYS: process.env.SIGNED_BYTES_KEYS!, AGENT_SECRET_KEY: Keypair.random().secret(), EXECUTION_SOURCE_SECRET_KEY: Keypair.random().secret(),
    });
    try {
      expect(await worker.saw("execution worker ready")).toBe(true);
      await pause(1500);
      proxy.cut();
      await pause(2500);
      proxy.restore();
      await pause(1500);
      expect(worker.child.exitCode).toBeNull();
    } finally {
      proxy.restore();
      worker.child.kill("SIGKILL");
      await worker.exit;
    }
  });

  it("does not kill a process that holds a lock when the connection drops", async () => {
    const holder = start("./lock-holder.ts", { DATABASE_URL: proxied });
    try {
      expect(await holder.saw("locked")).toBe(true);
      proxy.cut();
      expect(await holder.saw("survived")).toBe(true);
    } finally {
      proxy.restore();
      holder.child.kill("SIGKILL");
      await holder.exit;
    }
  });
});
