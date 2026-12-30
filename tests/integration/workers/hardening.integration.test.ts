/** Real Postgres, fixture RPC (LOCAL_UNIT chain data). */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createExecutionStore } from "../../../packages/ledger/src/index.ts";
import { closeAbandoned, reconcileOpen } from "../../../workers/workflow/src/dispatch.ts";
import { harness, seededDatabase, type Db } from "./support.ts";

let db: Db;
beforeAll(async () => { db = await seededDatabase(); }, 60_000);
afterAll(async () => { await db.drop(); }, 60_000);

const insert = async (state: string, age = "1 hour") => {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO executions (id, action_key, kind, state, expected, updated_at)
     VALUES ($1, $2, 'SPONSORED', $3, '{"source":"GFIXTURE"}', now() - $4::interval)`, [id, `fixture:${id}`, state, age]);
  return id;
};
const stateOf = async (id: string) => (await db.pool.query("SELECT state, denial_code FROM executions WHERE id = $1", [id])).rows[0];

describe("chores", () => {
  it("close a row abandoned before anything was sent, and leave a fresh one", async () => {
    const [old, fresh] = [await insert("SIMULATED"), await insert("SIMULATED", "1 minute")];
    await closeAbandoned(db.pool, createExecutionStore(db.pool));
    expect(await stateOf(old)).toEqual({ state: "REJECTED", denial_code: "ABANDONED" });
    expect((await stateOf(fresh)).state).toBe("SIMULATED");
  });

  it("look at every unresolved row in turn, even when none can be settled", async () => {
    await db.pool.query("TRUNCATE executions CASCADE");
    const ids: string[] = [];
    for (let i = 0; i < 51; i++) ids.push(await insert("UNKNOWN", `${100 - i} minutes`));
    const seen = new Set<string>();
    const look = async (id: string) => { seen.add(id); throw new Error("unreachable"); };
    await reconcileOpen(db.pool, look);
    await reconcileOpen(db.pool, look);
    expect(seen.size).toBe(51);
  });
});

describe("agent signing", () => {
  it("refuses a stored ALLOW it cannot evaluate again, and sends nothing", async () => {
    const t = harness(db);
    const { executionId, planId } = await t.queue() as { executionId: string; planId?: string };
    await db.pool.query("UPDATE plans SET inputs = NULL WHERE $1::text IS NOT NULL", [planId ?? executionId]);
    await t.make().process(executionId).catch(() => {});
    expect((await t.row(executionId)).denial_code).toMatch(/KERNEL/);
    expect(t.rpc.sent).toHaveLength(0);
  });
});
