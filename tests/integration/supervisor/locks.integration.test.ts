/**
 * P13-T04, local part: real Postgres, the real rules planner and kernel, fixture facts. No Temporal and no chain, so
 * this is not the LOCAL_UPSTREAM workflow evidence on its own.
 */
import { createPool, type Pool } from "../../../packages/ledger/src/index.ts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { adapterSet, createSupervisorService, type VaultLocks } from "../../../packages/supervisor/src/index.ts";
import {
  createLineageStore, createVaultLocks, listTraces, migrateSupervisor, putTrace,
} from "../../../packages/supervisor/src/postgres/index.ts";
import { adapters, EXPECTED, facts, NET, request, VAULT, type Fixtures } from "../../../packages/supervisor/test/harness.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let other: Pool;
beforeAll(async () => {
  db = await temporaryDatabase();
  await migrateSupervisor(db.pool);
  // A second pool stands for a second process: nothing is shared but the database.
  other = createPool(db.url);
});
afterAll(async () => {
  await other.end();
  await db.drop();
});

const vaultName = (c: string) => `C${c.repeat(55)}`;
const ref = (c: string) => ({ networkId: NET, vault: vaultName(c) });
const claim = (locks: VaultLocks, c: string, taskId: string, over: object = {}) =>
  locks.claim({ ...ref(c), taskId, snapshotHash: "a".repeat(64), ledgerFrom: 100, generation: 0n, ttlMs: 60_000, ...over });
const codes = (results: PromiseSettledResult<unknown>[]) =>
  results.map((r) => (r.status === "fulfilled" ? "OK" : (r.reason as { code: string }).code)).sort();

describe("vault snapshot locks", () => {
  it("lets exactly one of many concurrent plans hold a vault", async () => {
    const a = createVaultLocks(db.pool);
    const b = createVaultLocks(other);
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) =>
      claim(i % 2 ? a : b, "B", `many-${i}`, { snapshotHash: i.toString(16).repeat(64) })));
    expect(codes(results)).toEqual(["OK", ...Array<string>(11).fill("VAULT_BUSY")]);
  });

  it("refuses the older plan as stale once another settled, and a snapshot read before that ledger", async () => {
    const locks = createVaultLocks(db.pool);
    const generation = await locks.generation(ref("D"));
    await claim(locks, "D", "first", { generation });
    await locks.begin("first");
    await locks.settle("first", 200);
    await expect(claim(locks, "D", "second", { generation })).rejects.toMatchObject({ code: "STALE_SNAPSHOT" });
    const next = await locks.generation(ref("D"));
    expect(next).toBe(generation + 1n);
    await expect(claim(locks, "D", "lagging", { generation: next, ledgerFrom: 199 })).rejects.toMatchObject({ code: "STALE_SNAPSHOT" });
    await claim(locks, "D", "fresh", { generation: next, ledgerFrom: 200 });
  });

  it("expires a plan nobody took, but never one that was taken", async () => {
    const locks = createVaultLocks(db.pool);
    await claim(locks, "E", "idle", { ttlMs: 20 });
    await new Promise((r) => setTimeout(r, 60));
    await expect(locks.begin("idle")).rejects.toMatchObject({ code: "CLAIM_NOT_OPEN" });
    await claim(locks, "E", "taken", { ttlMs: 200 });
    await locks.begin("taken");
    await new Promise((r) => setTimeout(r, 250));
    await expect(claim(locks, "E", "later")).rejects.toMatchObject({ code: "VAULT_BUSY" });
    await locks.abandon("taken");
    await expect(claim(locks, "E", "later")).rejects.toMatchObject({ code: "VAULT_BUSY" });
  });
});

function service(locks: VaultLocks, pool: Pool, f: Fixtures = facts()) {
  return createSupervisorService({
    adapters: () => adapterSet(EXPECTED, adapters(f), "TEST_FIXTURE"), locks, lineage: createLineageStore(pool),
  });
}

describe("competing supervisor runs for one vault", () => {
  it("produces one plan; the others are refused, and lineage and traces are stored", async () => {
    const runs = await Promise.all([db.pool, other].flatMap((pool, p) =>
      [1, 2].map((i) => service(createVaultLocks(pool), pool).run(request({ taskId: `compete-${p}-${i}` })))));
    expect(runs.filter((r) => r.plan !== null)).toHaveLength(1);
    for (const r of runs.filter((x) => x.plan === null)) expect(r.trace.outcome.reasons).toEqual(["VAULT_BUSY"]);
    const won = runs.find((r) => r.plan !== null)!;
    expect(won.plan!.snapshotHash).toBe(won.trace.snapshotId);

    const { rows } = await db.pool.query(
      "SELECT role, parent_id, status, capabilities FROM supervisor_tasks WHERE root_id = $1 ORDER BY task_id", [won.trace.taskId]);
    expect(rows.map((r) => [r.role, r.parent_id])).toEqual([
      ["SUPERVISOR", null], ["RESEARCH", won.trace.taskId], ["RISK", won.trace.taskId], ["PLANNER", won.trace.taskId],
    ]);
    expect(rows.every((r) => r.status === "DONE")).toBe(true);

    for (const r of runs) await putTrace(db.pool, { networkId: NET, vault: VAULT }, r.trace);
    expect(await listTraces(db.pool, { networkId: NET, vault: VAULT })).toHaveLength(4);
  });

  it("refuses a run whose facts were read before another plan settled", async () => {
    const real = createVaultLocks(db.pool);
    const V = { networkId: NET, vault: VAULT };
    await db.pool.query("UPDATE supervisor_claims SET state = 'ABANDONED' WHERE vault = $1", [VAULT]);
    // Another plan is claimed, executed and settled after this run has noted the generation.
    const racing: VaultLocks = {
      ...real,
      async claim(c) {
        await real.claim({ ...c, taskId: "overtaker" });
        await real.begin("overtaker");
        await real.settle("overtaker", 400);
        await real.claim(c);
      },
    };
    const { plan, trace } = await service(racing, db.pool).run(request({ taskId: "overtaken" }));
    expect(plan).toBeNull();
    expect(trace.outcome.reasons).toEqual(["STALE_SNAPSHOT"]);
    expect(await real.generation(V)).toBe(1n);
  });

  it("refuses to reuse a task id", async () => {
    const s = service(createVaultLocks(db.pool), db.pool);
    await s.run(request({ taskId: "once" }));
    await expect(s.run(request({ taskId: "once" }))).rejects.toMatchObject({ code: "TASK_DUPLICATE" });
  });
});
