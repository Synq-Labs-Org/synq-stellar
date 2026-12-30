/**
 * TESTNET. The same kill points against the released contracts: real worker processes, killed, then replaced.
 * Each case that sends submits one real supply: SYNC_UPSTREAM_SEND=yes, after tests/integration/outage-upstream/setup.ts crash.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { facts, group, hasGroup, key, node, PASSPHRASE, RPC_URL, secretOf, seedRows, SEND, spentOf, UNIT, writeEvidence, readState, type Group } from "../outage-upstream/lib.ts";
import { queueSupply } from "../outage-upstream/queue.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { CASES } from "./cases.ts";
import { journalOf, sourceHistory, type LoggedCall } from "./history.ts";
import { killAll, startWorker } from "./processes.ts";
import type { WorkerInit } from "./worker-process.ts";

const AMOUNT = 10n * UNIT;

describe.skipIf(!SEND || !hasGroup("crash"))("crash matrix against the real contracts", () => {
  let g: Group;
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  const results: Record<string, unknown>[] = [];
  const landed: string[] = [];
  const logs = mkdtempSync(join(tmpdir(), "sync-crash-calls-"));
  beforeAll(async () => {
    g = group("crash");
    db = await temporaryDatabase();
    await seedRows(db.pool, g);
    // Committed state changes only: a rolled-back transaction leaves no row here either.
    await db.pool.query(`
      CREATE TABLE state_changes (seq bigserial PRIMARY KEY, execution_id uuid NOT NULL, state text NOT NULL);
      CREATE FUNCTION record_state_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        INSERT INTO state_changes (execution_id, state) VALUES (NEW.id, NEW.state); RETURN NEW; END $$;
      CREATE TRIGGER executions_state_change AFTER UPDATE ON executions FOR EACH ROW
        WHEN (OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION record_state_change();`);
  }, 60_000);
  afterAll(async () => { killAll(); await db.drop(); rmSync(logs, { recursive: true, force: true }); });

  it.each(CASES)("$step", async (c) => {
    await db.pool.query("DELETE FROM executions");
    const spentBefore = await spentOf(g);
    const sequence = async () => BigInt((await node.getAccount(key("source-crash").publicKey())).sequenceNumber());
    const sequenceBefore = await sequence();
    const { executionId } = await queueSupply(db.pool, g, AMOUNT);
    const callLog = join(logs, `${executionId}.jsonl`);
    writeFileSync(callLog, "");
    const callsSoFar = (): LoggedCall[] => (existsSync(callLog) ? readFileSync(callLog, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LoggedCall);
    const start = (fault: WorkerInit["fault"], maxTicks: number) => startWorker({
      databaseUrl: db.url, rpc: { url: RPC_URL, passphrase: PASSPHRASE }, contracts: g.contracts,
      agentSecret: secretOf("agent-crash"), sourceSecret: secretOf("source-crash"), fault, maxTicks, callLog,
    }, () => {});
    const row = async () => (await db.pool.query("SELECT * FROM executions WHERE id = $1", [executionId])).rows[0];

    const worker = start({ point: c.point, nth: 1 }, 1);
    await worker.atFault;
    const killIssuedAt = new Date().toISOString();
    const signal = await worker.kill();
    expect(signal).toBe("SIGKILL");
    const killed = await row();
    expect(killed.state).toBe(c.stateAtKill);
    expect(callsSoFar().filter((x) => x.method === "sendTransaction")).toHaveLength(c.sentAtKill);
    // What the network itself says about the stored hash, asked by the test right after the kill.
    const networkAtKill = killed.tx_hash ? (await node.getTransaction(killed.tx_hash)).status : null;
    if (!c.sentAtKill && killed.tx_hash) expect(networkAtKill).toBe("NOT_FOUND");
    if (c.point === "confirmation_received" || c.point === "after_confirm") expect(networkAtKill).toBe("SUCCESS");
    // A send that never left is only closed once its two minute window has passed.
    if (c.sent === 0) await new Promise((done) => setTimeout(done, 150_000));
    for (let i = 0; i < 30 && !["RECONCILED", "FAILED"].includes((await row()).state); i++) {
      await start(null, 1).done;
      await new Promise((done) => setTimeout(done, 2_000));
    }

    const end = await row();
    expect(end.state).toBe(c.sent ? "RECONCILED" : "FAILED");
    const calls = callsSoFar();
    const sends = calls.filter((x) => x.method === "sendTransaction");
    expect(sends.map((x) => x.txHash)).toEqual(c.sent ? [end.tx_hash] : []);
    const later = calls.filter((x) => x.pid !== worker.pid);
    const first = killed.tx_hash ? later.findIndex((x) => x.txHash === killed.tx_hash) : -1;
    const firstAboutHash = first < 0 ? null : later[first]!;
    // A replacement never sends what may already have been sent: it asks by hash, and until then it only reads.
    if (c.stateAtKill === "SUBMITTED") {
      expect(firstAboutHash).toMatchObject({ method: "getTransaction" });
      expect(later.slice(0, first).filter((x) => !["getNetwork", "getLatestLedger", "getLedgerEntries"].includes(x.method))).toEqual([]);
      expect(later.filter((x) => x.method === "sendTransaction")).toEqual([]);
    }
    // Stored but never marked as sent: the same bytes go out, with no lookup first, by design.
    if (c.stateAtKill === "SIGNED_PERSISTED") expect(firstAboutHash).toMatchObject({ method: "sendTransaction" });
    if (killed.tx_hash) expect(end.tx_hash).toBe(killed.tx_hash);
    const states: string[] = (await db.pool.query("SELECT state FROM state_changes WHERE execution_id = $1 ORDER BY seq", [executionId]))
      .rows.map((r: { state: string }) => r.state);
    expect(new Set(states).size).toBe(states.length);
    // Whether a lookup finds it still pending depends on the network's timing; every other step is fixed.
    expect(states.filter((x) => x !== "UNKNOWN")).toEqual(c.path.filter((x) => x !== "UNKNOWN"));
    // The chain's own count, independent of what the workers reported.
    expect(await sequence() - sequenceBefore).toBe(BigInt(c.sent));
    const moved = await spentOf(g) - spentBefore;
    expect(moved).toBe(c.sent ? AMOUNT : 0n);
    if (c.sent) landed.push(end.tx_hash);
    results.push({
      step: c.step, killed: { pid: worker.pid, signal, issuedAt: killIssuedAt },
      stateAtKill: c.stateAtKill, rowAtKill: { txHash: killed.tx_hash, attempts: killed.attempts, denialCode: killed.denial_code }, networkAtKill,
      replacementPids: [...new Set(later.map((x) => x.pid))],
      firstReplacementCallAboutHash: firstAboutHash, replacementCallsBeforeIt: first < 0 ? null : first,
      ...(c.stateAtKill === "SIGNED_PERSISTED" ? { note: "stored bytes never marked as sent may have gone nowhere, so they are sent without a lookup, by design" } : {}),
      ...(c.stateAtKill === "CONFIRMED" ? { note: "the receipt was already stored, so the replacement only checks the effect and need not ask about the hash" } : {}),
      states, end: end.state, txHash: end.tx_hash, sends: sends.length, movedAtoms: moved,
      rpcCalls: calls.map((x) => ({ ...x, phase: x.pid === worker.pid ? "before kill" : "after kill" })),
    });
  }, 600_000);

  it("records the run", async () => {
    expect(results).toHaveLength(CASES.length);
    writeEvidence("P13", "crash-matrix", {
      case: "P13-T03", contracts: g.contracts, wasmHashes: g.release, agent: g.agent, sourceAccount: g.source,
      expected: "a replacement worker looks the existing hash up first; each step ends in one state change and at most one effect",
      members: "plain testnet keypairs, not smart accounts",
      faults: "SIGKILL of a local worker process stopped at a named point; public testnet RPC, no proxy; local Postgres; no Temporal in this run",
      callRecord: "rpcCalls lists every RPC call of every worker process, appended to a file before the call was made; the test's own reads are not in it. txHash is null for calls that are not about one transaction.",
      sourceAccountHistory: {
        note: "every transaction Horizon holds for this test's source account, earlier attempts included; an attempt that never reached the ledger leaves nothing here",
        transactions: await sourceHistory(g.source, PASSPHRASE, landed),
      },
      setupJournal: journalOf(readState("journal.json", {}), "crash:"),
      observed: { cases: results }, transactions: await Promise.all(landed.map((hash, i) => facts(`supply-${i + 1}`, hash))),
    });
  }, 600_000);
});
