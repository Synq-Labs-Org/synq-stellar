import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearGap, createExecutionStore, getSnapshot, migrate, putSnapshot, readCursor, recordEventPage } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
beforeAll(async () => { db = await temporaryDatabase(); });
afterAll(async () => { await db.drop(); });

const hex = (c: string) => c.repeat(64);

describe("ledger repositories", () => {
  it("migrates once, even concurrently, and refuses an edited migration", async () => {
    expect(await Promise.all([migrate(db.pool), migrate(db.pool)])).toEqual([[], []]);
    const dir = mkdtempSync(`${tmpdir()}/sync-mig-`);
    copyFileSync(fileURLToPath(new URL("../../../infra/migrations/0001_init.sql", import.meta.url)), `${dir}/0001_init.sql`);
    writeFileSync(`${dir}/0001_init.sql`, "SELECT 1;");
    await expect(migrate(db.pool, dir)).rejects.toMatchObject({ code: "MIGRATION_CHANGED" });
  });

  it("keeps action_key unique and transitions by compare-and-swap", async () => {
    const store = createExecutionStore(db.pool);
    const input = { actionKey: "k1", kind: "TEST", expected: { source: "G" } };
    const [a, b] = await Promise.all([store.open(input), store.open(input)]);
    expect(a.id).toBe(b.id);
    const results = await Promise.allSettled([store.transition(a.id, 0, "VALIDATED"), store.transition(a.id, 0, "VALIDATED")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(store.transition(a.id, 0, "RESERVED")).rejects.toMatchObject({ code: "STALE_EXECUTION" });
    await expect(store.transition(a.id, 1, "CONFIRMED")).rejects.toMatchObject({ code: "ILLEGAL_TRANSITION" });
  });

  it("stores immutable snapshots", async () => {
    const s = { id: hex("a"), schemaVersion: 1, ledgerFrom: 10, ledgerTo: 12, quality: "OK", body: { b: "1", a: "2" } };
    await putSnapshot(db.pool, s);
    await putSnapshot(db.pool, s);
    expect(await getSnapshot(db.pool, s.id)).toEqual(s);
    await expect(putSnapshot(db.pool, { ...s, body: {} })).rejects.toMatchObject({ code: "SNAPSHOT_CONFLICT" });
    await expect(db.pool.query("UPDATE snapshots SET quality = 'X'")).rejects.toThrow("immutable row");
  });

  it("ingests events idempotently and keeps a gap flagged without moving the cursor", async () => {
    const event = { eventId: "1-0", contract: "C", ledger: 5, txHash: hex("b"), kind: "k", body: { topics: [], value: "" } };
    const page = { events: [event], next: { cursor: "c1", ledger: 5 }, gap: null };
    expect(await recordEventPage(db.pool, "vault", hex("c"), page)).toBe(1);
    expect(await recordEventPage(db.pool, "vault", hex("c"), page)).toBe(0);
    await recordEventPage(db.pool, "vault", hex("c"), { events: [], next: null, gap: { fromLedger: 5, oldestLedger: 900 } });
    await recordEventPage(db.pool, "vault", hex("c"), { events: [], next: { cursor: "c2", ledger: 6 }, gap: null });
    expect(await readCursor(db.pool, "vault")).toEqual({ cursor: "c2", ledger: 6, gapDetected: true });
    await clearGap(db.pool, "vault");
    expect((await readCursor(db.pool, "vault"))!.gapDetected).toBe(false);
  });
});
