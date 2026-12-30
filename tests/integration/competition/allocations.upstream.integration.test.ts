/**
 * TESTNET. Two real execution worker processes compete over two allocations of the same vault.
 * Submits real supplies: SYNC_UPSTREAM_SEND=yes, after setup.ts competition.
 */
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { killAll, startWorker } from "../crash-matrix/processes.ts";
import type { WorkerInit } from "../crash-matrix/worker-process.ts";
import { facts, group, hasGroup, key, leaseOf, node, PASSPHRASE, read, RPC_URL, secretOf, seedRows, SEND, UNIT, writeEvidence, type Group } from "../outage-upstream/lib.ts";
import { queueSupply } from "../outage-upstream/queue.ts";

describe.skipIf(!SEND || !hasGroup("competition"))("competing allocations on one real vault", () => {
  let g: Group;
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  const calls: { pid: number; method: string; hash: string }[] = [];
  const observed: Record<string, unknown> = {};
  const landed: string[] = [];

  beforeAll(async () => {
    g = group("competition");
    db = await temporaryDatabase();
    await seedRows(db.pool, g);
  }, 60_000);
  afterAll(async () => { killAll(); await db.drop(); });

  async function compete(amounts: bigint[]) {
    const before = await leaseOf(g);
    const sequence = async () => BigInt((await node.getAccount(key("source-competition").publicKey())).sequenceNumber());
    const sequenceBefore = await sequence();
    const sentBefore = calls.filter((c) => c.method === "sendTransaction").length;
    const queued = [];
    for (const amount of amounts) queued.push(await queueSupply(db.pool, g, amount));
    const gate = join(tmpdir(), `sync-gate-${queued[0]!.executionId}`);
    const init: WorkerInit = {
      databaseUrl: db.url, rpc: { url: RPC_URL, passphrase: PASSPHRASE }, contracts: g.contracts,
      agentSecret: secretOf("agent-competition"), sourceSecret: secretOf("source-competition"), fault: null, maxTicks: 60,
      gate: { point: "dispatch_read", file: gate },
    };
    const workers = [0, 1].map(() => startWorker(init, (child) => child.on("message", (m: { type: string; method: string; hash: string }) => {
      if (m.type === "call") calls.push({ pid: child.pid!, method: m.method, hash: m.hash });
    })));
    // Both have read the outbox with every allocation still untouched before either may act on it.
    await Promise.all(workers.map((w) => w.atFault));
    const held = await db.pool.query("SELECT state FROM executions WHERE id = ANY($1)", [queued.map((q) => q.executionId)]);
    expect(held.rows.map((r: { state: string }) => r.state)).toEqual(amounts.map(() => "PROPOSED"));
    writeFileSync(gate, "go");
    const reports = await Promise.all(workers.map((w) => w.done));
    rmSync(gate);
    // Both went on to work on an allocation, not only one of them.
    for (const report of reports) expect(report.seen.admitting ?? 0).toBeGreaterThan(0);
    const rows = await Promise.all(queued.map(async (q) => (await db.pool.query("SELECT state, denial_code, tx_hash, effect FROM executions WHERE id = $1", [q.executionId])).rows[0]));
    const after = await leaseOf(g);
    const sent = calls.filter((c) => c.method === "sendTransaction").map((c) => c.hash);
    expect(new Set(sent).size).toBe(sent.length);
    const reconciled = rows.filter((r) => r.state === "RECONCILED").map((r) => r.tx_hash);
    expect(sent.slice(sentBefore).sort()).toEqual([...reconciled].sort());
    expect(await sequence() - sequenceBefore).toBe(BigInt(reconciled.length));
    expect(after.spent as bigint).toBeLessThanOrEqual(after.budget as bigint);
    return { rows, spent: (after.spent as bigint) - (before.spent as bigint), workers: reports.map((r) => r.seen) };
  }

  it("rejects the second of two that only fit one at a time", async () => {
    const { rows, spent, workers } = await compete([100n * UNIT, 100n * UNIT]);
    expect(rows.map((r) => r.state).sort()).toEqual(["RECONCILED", "REJECTED"]);
    const refused = rows.find((r) => r.state === "REJECTED")!;
    expect(refused.denial_code).toBe("SIMULATION_FAILED");
    // 211 is OverBudget: the lease has no room left once the other allocation has landed.
    expect(refused.effect.error).toMatch(/Error\(Contract, #211\)/);
    expect(refused.tx_hash).toBeNull();
    expect(spent).toBe(100n * UNIT);
    landed.push(rows.find((r) => r.state === "RECONCILED")!.tx_hash);
    observed.overLimit = { rows, spentAtoms: spent, workers };
  }, 600_000);

  it("serialises two that both fit", async () => {
    const { rows, spent, workers } = await compete([20n * UNIT, 20n * UNIT]);
    expect(rows.map((r) => r.state)).toEqual(["RECONCILED", "RECONCILED"]);
    expect(rows[0].tx_hash).not.toBe(rows[1].tx_hash);
    expect(spent).toBe(40n * UNIT);
    landed.push(...rows.map((r) => r.tx_hash));
    observed.serialised = { rows, spentAtoms: spent, workers };
  }, 600_000);

  it("stayed inside the vault's limits, and records the run", async () => {
    // Vitest runs this step even when an earlier one failed: no record without every scenario.
    expect(Object.keys(observed).sort()).toEqual(["overLimit", "serialised"]);
    const valuation = await read<Record<string, bigint>>(g.contracts.vault, "valuation");
    // At least the tenth the mandate keeps liquid is still idle.
    expect(valuation.idle! * 10n).toBeGreaterThanOrEqual(valuation.nav!);
    writeEvidence("P13", "competing-allocations", {
      case: "P13-T04", contracts: g.contracts, wasmHashes: g.release, agent: g.agent, sourceAccount: g.source,
      expected: "competing allocations serialise or one is rejected, never over the period, budget or liquidity limits",
      members: "plain testnet keypairs, not smart accounts",
      faults: "none injected: a local barrier holds two local worker processes until both have read the same outbox; public testnet RPC; local Postgres",
      mechanism: "both workers share one source account and are serialised by the database lane; the stale allocation is refused by the real contracts at simulation, so it has no on-chain transaction",
      observed: { ...observed, valuation, workerProcesses: [...new Set(calls.map((c) => c.pid))].length },
      transactions: await Promise.all(landed.map((hash, i) => facts(`supply-${i + 1}`, hash))),
    });
  }, 600_000);
});
