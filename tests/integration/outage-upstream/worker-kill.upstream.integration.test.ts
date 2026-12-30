/**
 * TESTNET. The execution worker's own entry point (workers/execution/src/main.ts) as a separate process, SIGKILLed
 * while the RPC is out (INJECTED by the local proxy) and its send is uncertain, then started again.
 * SYNC_UPSTREAM_SEND=yes, after setup.ts outage.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { facts, group, GROUP_UUID, hasGroup, node, PASSPHRASE, ROOT, secretOf, seedRows, SEND, sleep, spentOf, UNIT, writeEvidence, type Group } from "./lib.ts";
import { rpcProxy } from "./proxy.ts";
import { queueSupply } from "./queue.ts";

const AMOUNT = UNIT;
const COMMAND = "SYNC_UPSTREAM_SEND=yes pnpm exec vitest run tests/integration/outage-upstream/worker-kill.upstream --maxWorkers=1";
const MAIN = fileURLToPath(new URL("workers/execution/src/main.ts", ROOT));

interface Row { state: string; denial_code: string | null; tx_hash: string | null; attempts: number }

describe.skipIf(!SEND || !hasGroup("outage"))("a worker process killed during an RPC outage", () => {
  let g: Group;
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  let proxy: Awaited<ReturnType<typeof rpcProxy>>;
  let spentAtStart: bigint;
  const live = new Set<ChildProcess>();
  const landed: string[] = [];
  const observed: Record<string, unknown> = {};

  function startWorker() {
    const output: string[] = [];
    const child = spawn(process.execPath, [MAIN], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env, DATABASE_URL: db.url, STELLAR_RPC_URL: proxy.url, STELLAR_NETWORK_PASSPHRASE: PASSPHRASE,
        AGENT_SECRET_KEY: secretOf("agent-outage"), EXECUTION_SOURCE_SECRET_KEY: secretOf("source-outage"),
      },
    });
    live.add(child);
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk: Buffer) => output.push(...chunk.toString().split("\n").filter(Boolean)));
    const exit = once(child, "exit").then(([, signal]) => { live.delete(child); return signal as NodeJS.Signals | null; });
    return { pid: child.pid!, output, kill: () => { child.kill("SIGKILL"); return exit; } };
  }
  const row = async (id: string) => (await db.pool.query(
    "SELECT state, denial_code, tx_hash, attempts FROM executions WHERE id = $1", [id])).rows[0] as Row;
  const rowsOf = (ids: string[]) => Promise.all(ids.map(row));
  const until = async (what: string, done: () => boolean | Promise<boolean>, seconds = 120) => {
    for (let i = 0; i < seconds * 4; i++) {
      if (await done()) return;
      await sleep(250);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const sentTimes = (hash: string) => proxy.sends().filter((h) => h === hash).length;

  beforeAll(async () => {
    g = group("outage");
    db = await temporaryDatabase();
    await seedRows(db.pool, g);
    await db.pool.query("INSERT INTO group_contracts (group_id, founders, asset, mandate, authority, vault) VALUES ($1,$2,$3,$4,$5,$6)",
      [GROUP_UUID, [g.founder], g.asset, g.contracts.mandate, g.contracts.authority, g.contracts.vault]);
    proxy = await rpcProxy();
    spentAtStart = await spentOf(g);
  }, 60_000);
  afterAll(async () => {
    for (const child of live) child.kill("SIGKILL");
    await proxy.close();
    await db.drop();
  });

  /** `send`: what happens to the first send. "hang-after" reaches the network, "hang" never does. */
  async function scenario(send: "hang-after" | "hang") {
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) ids.push((await queueSupply(db.pool, g, AMOUNT)).executionId);
    let out = false;
    proxy.state.fault = (c) => {
      if (out) return "500";
      if (c.method !== "sendTransaction") return undefined;
      out = true;
      return send;
    };
    const sendsBefore = proxy.sends().length;
    const first = startWorker();
    await until("the send", () => proxy.sends().length > sendsBefore);
    const hash = proxy.sends()[sendsBefore]!;
    const atKill = await rowsOf(ids);
    const signal = await first.kill();
    expect(signal).toBe("SIGKILL");
    expect(atKill.filter((r) => r.tx_hash === hash)).toMatchObject([{ state: "SUBMITTED" }]);
    expect(atKill.filter((r) => r.tx_hash === null)).toMatchObject([{ state: "PROPOSED" }]);
    const uncertain = ids[atKill.findIndex((r) => r.tx_hash === hash)]!;
    const waiting = ids.find((id) => id !== uncertain)!;

    // Restarted while the RPC is still out.
    const restartedAt = proxy.calls.length;
    const second = startWorker();
    await until("the restarted worker to fail against the outage", () => second.output.filter((l) => l.includes("deferred")).length >= 3);
    const whileOut = await rowsOf([uncertain, waiting]);
    expect(whileOut.map((r) => [r.tx_hash, r.attempts])).toEqual([[hash, 1], [null, 0]]);
    expect(proxy.sends().length).toBe(sendsBefore + 1);
    // Asked here, past the proxy: what really happened to the bytes.
    if (send === "hang-after") await until("the ledger to include it", async () => (await node.getTransaction(hash)).status === "SUCCESS", 60);
    const networkAtHeal = (await node.getTransaction(hash)).status;

    const healedAt = proxy.calls.length;
    proxy.heal();
    await until("the backlog to drain", async () => (await rowsOf(ids)).every((r) => ["RECONCILED", "FAILED", "REJECTED"].includes(r.state)), 300);
    const after = await rowsOf([uncertain, waiting]);
    await second.kill();

    const since = proxy.calls.slice(healedAt);
    const firstLookup = since.findIndex((c) => c.method === "getTransaction" && c.params.hash === hash);
    const firstSend = since.findIndex((c) => c.method === "sendTransaction");
    expect(firstLookup).toBeGreaterThanOrEqual(0);
    expect(firstSend).toBeGreaterThan(firstLookup);
    expect(proxy.calls.slice(restartedAt, healedAt).filter((c) => c.method === "sendTransaction")).toEqual([]);
    expect(sentTimes(hash)).toBe(1);
    expect(sentTimes(after[1]!.tx_hash!)).toBe(1);
    expect(after[0]).toMatchObject({ tx_hash: hash, attempts: 1 });
    expect(after[1]).toMatchObject({ state: "RECONCILED", attempts: 1 });
    return {
      uncertain: after[0]!, waiting: after[1]!,
      record: {
        killedPid: first.pid, restartedPid: second.pid, signal, atKill, whileOut, networkAtHeal, after,
        firstLookupAfterHealAt: firstLookup, firstSendAfterHealAt: firstSend, restartedWorkerLog: second.output.map((l) => l.replace(/postgres:\S+/g, "postgres")).slice(0, 12),
      },
    };
  }

  it("looks its send up by hash after the restart, never sends it again, and drains the backlog", async () => {
    const { uncertain, waiting, record } = await scenario("hang-after");
    expect(uncertain.state).toBe("RECONCILED");
    landed.push(uncertain.tx_hash!, waiting.tx_hash!);
    observed.acceptedByNetwork = record;
  }, 600_000);

  it("does the same when the send never arrived: failed only after its time bound, then the queue drains", async () => {
    const { uncertain, waiting, record } = await scenario("hang");
    expect([uncertain.state, uncertain.denial_code]).toEqual(["FAILED", "EXPIRED_NOT_INCLUDED"]);
    expect((await node.getTransaction(uncertain.tx_hash!)).status).toBe("NOT_FOUND");
    landed.push(waiting.tx_hash!);
    observed.neverArrived = record;
  }, 600_000);

  it("moved exactly what the landed transactions say, and records them", async () => {
    expect(Object.keys(observed).sort()).toEqual(["acceptedByNetwork", "neverArrived"]);
    expect(new Set(landed).size).toBe(landed.length);
    expect(await spentOf(g) - spentAtStart).toBe(AMOUNT * BigInt(landed.length));
    writeEvidence("P15", "worker-kill", {
      case: "P15-T05", command: COMMAND, contracts: g.contracts, wasmHashes: g.release, agent: g.agent, sourceAccount: g.source,
      members: "plain testnet keypairs, not smart accounts",
      faults: "INJECTED by a local proxy in front of the public testnet RPC (a withheld or dropped send, then HTTP 500 to every call); SIGKILL of the worker process; local Postgres",
      covers: "the execution worker's own entry point killed during an RPC outage with one send uncertain and one action queued",
      limits: [
        "the queued rows are written by the test through the product's enqueue, not by the API",
        "one kill instant per scenario, after the send left and before its answer; other instants are in the crash matrix",
        "one RPC provider",
      ],
      open: [
        "P15-T05: attestation outage is not part of this record (see attestation-outage.json)",
        "P15-T05: divergence between two RPC providers is not part of this record (see divergence.json)",
      ],
      expected: "the restarted worker looks the hash up first, sends nothing twice, and the backlog drains", observed,
      amountPerSupplyAtoms: AMOUNT, transactions: await Promise.all(landed.map((hash, i) => facts(`supply-${i + 1}`, hash))),
    });
  }, 600_000);
});
