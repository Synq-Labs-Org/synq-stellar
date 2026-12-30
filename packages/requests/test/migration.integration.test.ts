/** 0022 on the old schema with rows in it, and before or after its neighbours. */
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readDirectMessages, removeContact } from "../../conversation/src/index.ts";
import { migrate } from "../../ledger/src/index.ts";
import { changed, digest } from "../../../scripts/lib/schema-digest.ts";
import { befriend, CHOICES, emptyDatabase, MIGRATIONS, NETWORK, person, service, sql, XLM } from "./fixtures.ts";

const all = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const MINE = "0022_payment_requests.sql";
const SIGN_IN = "0029_sign_in_methods.sql";

describe("the request migration", () => {
  it("adds tables and one contacts trigger and leaves every old row and column as it was, with or without 0019 first", async () => {
    for (const before of [all.filter((f) => f < "0019"), all.filter((f) => f < "0022")]) {
      const db = await emptyDatabase();
      try {
        for (const file of before) await db.pool.query(sql(file));
        const [alice, bob] = [await person(db.pool), await person(db.pool)];
        const chat = await befriend(db.pool, alice, bob);
        const old = await digest(db.pool);
        await db.pool.query(sql(MINE));
        expect(changed(old, await digest(db.pool))).toEqual({
          rows: [], shape: [], triggers: ["public.contacts: contacts_end_payment_requests"],
          created: ["public.direct_cards", "public.payment_notices", "public.payment_request_attempts", "public.payment_requests", "public.transfer_receipts"],
        });
        // The rest still applies on top, and requests work on the result.
        for (const file of all.filter((f) => !before.includes(f) && f !== MINE)) await db.pool.query(sql(file));
        const { requests } = service(db.pool);
        const made = await requests.create(alice, randomUUID(), { personId: bob, assetId: XLM.id, amountAtoms: "1" });
        await removeContact(db.pool, alice, bob);
        expect((await requests.get(bob, made.id)).state).toBe("cancelled");
        expect(chat).toBeTruthy();
      } finally {
        await db.drop();
      }
    }
  }, 60_000);

  it("runs in order with every migration in the tree over a database with data, rewriting none of it", async () => {
    const db = await emptyDatabase();
    const old = mkdtempSync(join(tmpdir(), "sync-migrations-"));
    try {
      const source = fileURLToPath(MIGRATIONS).replace(/\/$/, "");
      for (const file of all.filter((f) => f < "0019")) cpSync(join(source, file), join(old, file));
      await migrate(db.pool, old);
      const [alice, bob, group] = [await person(db.pool), await person(db.pool), randomUUID()];
      const chat = await befriend(db.pool, alice, bob);
      // Written as it was then: today's code needs columns that come later.
      await db.pool.query("INSERT INTO direct_messages (chat_id, seq, id, sender, body, client_key) VALUES ($1, 1, $2, $3, 'hello', 'old')", [chat, randomUUID(), alice]);
      await db.pool.query("UPDATE direct_chats SET next_seq = 2 WHERE id = $1", [chat]);
      await db.pool.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", ["b".repeat(64), alice]);
      await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'Old', $3)", [group, "c".repeat(64), alice]);
      await db.pool.query("INSERT INTO executions (id, action_key, group_id, kind, state, tx_hash, expected) VALUES ($1,'k',$2,'DEPOSIT','CONFIRMED',$3,'{}')",
        [randomUUID(), group, "f".repeat(64)]);
      const before = await digest(db.pool);
      const session = async () => (await db.pool.query("SELECT token_hash, user_id, expires_at, revoked_at FROM sessions ORDER BY 1")).rows;
      const sessions = await session();
      const oldGroup = async () => (await db.pool.query("SELECT id, chain_group_id, name, created_by, created_at FROM groups")).rows;
      const groups = await oldGroup();
      const people = async () => (await db.pool.query("SELECT to_jsonb(u) - 'closed_at' AS u FROM users u ORDER BY id")).rows;
      const persons = await people();
      const written = async () => (await db.pool.query("SELECT chat_id, seq, id, sender, body, client_key, sent_at FROM direct_messages")).rows;
      const messages = await written();
      for (const file of all.filter((f) => f >= "0019" && f < SIGN_IN)) cpSync(join(source, file), join(old, file));
      expect(await migrate(db.pool, old)).toEqual(all.filter((f) => f >= "0019" && f < SIGN_IN));
      const difference = changed(before, await digest(db.pool));
      expect([difference.rows, difference.shape]).toEqual([[], []]);
      // The sign-in methods add columns to sessions, a group gains its intended holding, and a message the time its words
      // were erased, with new guards on both sorts of message, and a passkey the ledger it was last seen at, and a person the time their account closed, and a membership its own address
      // for that group: no other old table is touched, and what was there stays the same.
      expect(await migrate(db.pool, source)).toEqual(all.filter((f) => f >= SIGN_IN));
      const last = changed(before, await digest(db.pool));
      expect([last.rows, [...new Set(last.shape)]]).toEqual([
        ["public.direct_messages", "public.groups", "public.sessions", "public.users"],
        ["public.chat_events", "public.credentials", "public.direct_messages", "public.groups", "public.memberships", "public.sessions", "public.users"],
      ]);
      expect(await session()).toEqual(sessions);
      expect(await oldGroup()).toEqual(groups);
      expect(persons).toHaveLength(2);
      expect(await people()).toEqual(persons);
      expect((await db.pool.query("SELECT 1 FROM users WHERE closed_at IS NOT NULL")).rowCount).toBe(0);
      expect(messages).toHaveLength(1);
      expect(await written()).toEqual(messages);
      expect((await db.pool.query("SELECT count(*)::int AS n FROM payment_notices")).rows[0]).toEqual({ n: 0 });
      const { requests } = service(db.pool);
      const made = await requests.create(alice, randomUUID(), { personId: bob, assetId: XLM.id, amountAtoms: "1" });
      expect((await requests.get(bob, made.id)).state).toBe("open");
      expect((await readDirectMessages(db.pool, bob, chat)).messages.map((m) => m.text)).toEqual(["hello"]);
    } finally {
      rmSync(old, { recursive: true, force: true });
      await db.drop();
    }
  }, 60_000);

  it("holds a request's attempt while the engine's intent is open, whichever migration came first", async () => {
    const engine = "0020_payment_intents.sql";
    for (const engineFirst of [true, false]) {
      const db = await emptyDatabase();
      try {
        for (const file of all.filter((f) => f < "0020")) await db.pool.query(sql(file));
        // The engine's table where its migration is in the tree, else the two columns the guard reads.
        const theirs = existsSync(new URL(engine, MIGRATIONS)) ? sql(engine) : "CREATE TABLE payment_intents (id hash32 PRIMARY KEY, closed_at timestamptz)";
        for (const migration of engineFirst ? [theirs, sql(MINE)] : [sql(MINE), theirs]) await db.pool.query(migration);
        const [alice, bob] = [await person(db.pool), await person(db.pool)];
        await befriend(db.pool, alice, bob);
        const { requests } = service(db.pool);
        const made = await requests.create(alice, randomUUID(), { personId: bob, assetId: XLM.id, amountAtoms: "1" });
        const { intentId } = await requests.pay(bob, made.id, CHOICES);
        // Stand in for the engine's row, which its own triggers let only the engine write.
        const client = await db.pool.connect();
        try {
          await client.query("SET session_replication_role = replica");
          if (existsSync(new URL(engine, MIGRATIONS))) {
            await client.query(`INSERT INTO payment_intents (id, user_id, network_id, idempotency_key, terms, terms_hash, effect_hash, state)
              VALUES ($1,$2,$3,'key-12345','{}',$1,$1,'DRAFT')`, [intentId, bob, NETWORK]);
          } else await client.query("INSERT INTO payment_intents (id) VALUES ($1)", [intentId]);
          await client.query("RESET session_replication_role");
        } finally {
          client.release();
        }
        const release = () => db.pool.query("UPDATE payment_request_attempts SET released_at = now() WHERE intent_id = $1", [intentId]);
        await expect(release()).rejects.toThrow(/keeps its request/);
        const closing = await db.pool.connect();
        try {
          await closing.query("SET session_replication_role = replica");
          await closing.query("UPDATE payment_intents SET closed_at = now() WHERE id = $1", [intentId]);
          await closing.query("RESET session_replication_role");
        } finally {
          closing.release();
        }
        expect((await release()).rowCount).toBe(1);
      } finally {
        await db.drop();
      }
    }
  }, 60_000);
});
