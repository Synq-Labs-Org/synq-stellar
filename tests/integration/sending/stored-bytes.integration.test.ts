/** Signed bytes at rest and the lane lock, on a real temporary Postgres with a fixture RPC (LOCAL_UNIT chain data). */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configured, createExecutionStore, prepareSignedBytes } from "../../../packages/ledger/src/index.ts";
import { harness, seededDatabase, type Db } from "../workers/support.ts";

let db: Db;
const keys = process.env.SIGNED_BYTES_KEYS!;
beforeAll(async () => { db = await seededDatabase(); }, 60_000);
afterAll(async () => { process.env.SIGNED_BYTES_KEYS = keys; await db.drop(); }, 60_000);

const otherKey = () => `test:${randomBytes(32).toString("base64")}`;

/** An agent transaction signed and stored, and not yet sent. */
async function persisted() {
  const t = harness(db);
  const { executionId } = await t.queue();
  await expect(t.dieAt("after_persist").process(executionId)).rejects.toThrow("crash after_persist");
  return { t, executionId, stored: await t.row(executionId) };
}

describe("signed bytes", () => {
  it("are stored encrypted and dropped once nothing will read them", async () => {
    const { t, executionId, stored } = await persisted();
    expect(stored.signed_xdr).toMatch(/^enc1:test:/);
    await t.make().tick();
    expect(await t.row(executionId)).toMatchObject({ state: "RECONCILED", signed_xdr: null, tx_hash: stored.tx_hash });
    expect(t.rpc.sent).toEqual([stored.tx_hash]);
  });

  it.each([["a wrong key", otherKey()], ["no key", ""]])("with %s nothing is rebuilt, sent or moved", async (_name, key) => {
    const { t, executionId, stored } = await persisted();
    process.env.SIGNED_BYTES_KEYS = key;
    await t.make().tick();
    await expect(prepareSignedBytes(db.pool)).rejects.toThrow(/SIGNED_BYTES|ENV_INVALID/);
    expect(await t.row(executionId)).toMatchObject({ state: "SIGNED_PERSISTED", signed_xdr: stored.signed_xdr, version: stored.version });
    expect(t.rpc.sent).toEqual([]);
    process.env.SIGNED_BYTES_KEYS = keys;
    await t.make().tick();
    expect(t.rpc.sent).toEqual([stored.tx_hash]);
  });

  it("are bound to their own row", async () => {
    const [first, second] = [await persisted(), await persisted()];
    await db.pool.query("UPDATE executions SET signed_xdr = $2 WHERE id = $1", [second.executionId, first.stored.signed_xdr]);
    await expect(createExecutionStore(db.pool).get(second.executionId)).rejects.toMatchObject({ code: "SIGNED_BYTES_UNREADABLE" });
    await db.pool.query("UPDATE executions SET state = 'FAILED', signed_xdr = NULL WHERE id IN ($1, $2)", [first.executionId, second.executionId]);
  });

  it("left in plaintext by an earlier version are sealed or cleared, and stay resolvable", async () => {
    const insert = async (state: string) => {
      const id = randomUUID();
      await db.pool.query("INSERT INTO executions (id, action_key, kind, state, expected, tx_hash, signed_xdr) VALUES ($1, $2, 'SPONSORED', $3, '{}', $4, 'PLAINTEXT')",
        [id, `old:${id}`, state, randomBytes(32).toString("hex")]);
      return id;
    };
    const column = async (id: string) => (await db.pool.query("SELECT signed_xdr FROM executions WHERE id = $1", [id])).rows[0].signed_xdr as string | null;
    const [settled, open] = [await insert("FAILED"), await insert("UNKNOWN")];
    await db.pool.query(readFileSync(new URL("../../../infra/migrations/0008_signed_bytes.sql", import.meta.url), "utf8"));
    expect([await column(settled), await column(open)]).toEqual([null, "PLAINTEXT"]);
    expect((await createExecutionStore(db.pool).get(open)).signedXdr).toBe("PLAINTEXT");
    await prepareSignedBytes(db.pool);
    expect(await column(open)).toMatch(/^enc1:/);
    expect((await createExecutionStore(db.pool).get(open)).signedXdr).toBe("PLAINTEXT");
    await db.pool.query("UPDATE executions SET state = 'FAILED', signed_xdr = NULL WHERE id = $1", [open]);
  });
});

describe("a holder that lost its database session", () => {
  it("takes no further step towards signing or sending", async () => {
    const store = createExecutionStore(db.pool);
    let row = await store.open({ actionKey: `lane:${randomUUID()}`, kind: "SPONSORED", expected: { source: "GLANE" } });
    row = await store.transition(row.id, row.version, "VALIDATED");
    row = await store.transition(row.id, row.version, "RESERVED");
    await store.withLane("GLANE", async () => {
      await db.pool.query(`SELECT pg_terminate_backend(l.pid) FROM pg_locks l JOIN pg_database d ON d.oid = l.database
        WHERE l.locktype = 'advisory' AND d.datname = current_database() AND l.pid <> pg_backend_pid()`);
      await expect(store.transition(row.id, row.version, "SIMULATED")).rejects.toMatchObject({ code: "LOCK_LOST" });
    });
    expect((await store.get(row.id)).state).toBe("RESERVED");
  });
});

describe("agent transactions", () => {
  it("are counted against a daily quota, and refused unsigned when it is spent", async () => {
    const t = harness(db);
    const { executionId } = await t.queue();
    const none = { maxStroops: 0n, maxOperations: 0 };
    await t.make({ limits: { perGroup: none, global: none } }).process(executionId);
    expect(await t.row(executionId)).toMatchObject({ state: "REJECTED", denial_code: "SPONSOR_QUOTA_EXCEEDED", signed_xdr: null });
    expect(t.rpc.sent).toEqual([]);
  });
});

describe("operator limits", () => {
  it("change only what they name, and refuse anything else", () => {
    const defaults = { global: { maxStroops: 5n, maxOperations: 2 }, days: 7 };
    expect(configured("X", defaults, '{"global":{"maxStroops":"9"}}')).toEqual({ global: { maxStroops: 9n, maxOperations: 2 }, days: 7 });
    for (const bad of ["{", '{"other":1}', '{"days":-1}', '{"days":"7"}', '{"global":{"maxStroops":1.5}}']) {
      expect(() => configured("X", defaults, bad), bad).toThrow("ENV_INVALID");
    }
  });
});
