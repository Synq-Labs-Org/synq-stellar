/** What the two AI roles may do, read from the catalogue and tried from the `sync_ai` login itself. */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../../../packages/ledger/src/index.ts";
import { createDatabase, type TestDatabase } from "./database.ts";

let db: TestDatabase;
beforeAll(async () => { db = await createDatabase(); }, 60_000);
afterAll(async () => { await db?.drop(); }, 60_000);

const OURS = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'";
const READS = [
  "ai_catch_up(p_turn uuid)", "ai_draft_chat(p_turn uuid)", "ai_members(p_turn uuid)", "ai_open_turn(p_turn uuid)", "ai_own_messages(p_turn uuid)",
  "ai_question(p_turn uuid)", "ai_recent_chat(p_turn uuid)",
  "ai_search_chat(p_turn uuid, p_words text[], p_from timestamp with time zone, p_to timestamp with time zone, p_before uuid, p_limit integer)",
  "ai_talk(p_turn uuid)", "ai_wishes(p_turn uuid)",
];

const rows = async <R extends object>(text: string, values: unknown[] = []): Promise<R[]> => (await db.pool.query<R>(text, values)).rows;

/** Every table and view `role` may touch in any way, with how. */
const tables = async (role: string) => rows<{ name: string; may: string }>(
  `SELECT c.relname AS name, string_agg(p, ',' ORDER BY p) AS may FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
    WHERE ${OURS} AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
      AND (has_table_privilege($1, c.oid, p) OR (p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') AND has_any_column_privilege($1, c.oid, p)))
    GROUP BY c.relname ORDER BY c.relname`, [role]);

const functions = async (role: string) => (await rows<{ f: string }>(
  `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE ${OURS} AND has_function_privilege($1, p.oid, 'EXECUTE') ORDER BY 1`, [role])).map((r) => r.f);

const sequences = async (role: string) => rows(
  `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${OURS} AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege($1, c.oid, 'USAGE, SELECT, UPDATE') ELSE false END`, [role]);

describe("the rights of sync_ai", () => {
  it("has no table, view or sequence, and runs exactly the read functions, each taking a turn and no person or group", async () => {
    expect(await tables("sync_ai")).toEqual([]);
    expect(await sequences("sync_ai")).toEqual([]);
    expect(await functions("sync_ai")).toEqual(READS);
    for (const read of READS) expect(read).toMatch(/^ai_[a-z_]+\(p_turn uuid(, p_(words|from|to|before|limit) [a-z\[\] ]+)*\)$/);
  });

  it("is no superuser, bypasses nothing, belongs to no other role and cannot make anything", async () => {
    for (const role of ["sync_ai", "sync_ai_owner"]) {
      expect(await rows(
        `SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication,
                (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS member_of,
                has_schema_privilege(r.oid, 'public', 'CREATE') AS may_create, has_database_privilege(r.oid, current_database(), 'CREATE, TEMPORARY') AS may_make
           FROM pg_roles r WHERE rolname = $1`, [role])).toEqual([{
        rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, member_of: 0, may_create: false, may_make: false,
      }]);
    }
    expect((await rows<{ rolcanlogin: boolean }>("SELECT rolcanlogin FROM pg_roles WHERE rolname = 'sync_ai_owner'"))[0]!.rolcanlogin).toBe(false);
  });

  it("the owner of the reads may read only what they need, and write only what was read", async () => {
    expect(await tables("sync_ai_owner")).toEqual([
      ...["ai_allowed_groups", "ai_blocked_sources", "ai_consents", "ai_notice_versions", "ai_person_on", "ai_readable_messages", "ai_speakers", "ai_switches"].map((name) => ({ name, may: expect.any(String) })),
      { name: "ai_turn_reads", may: "INSERT,SELECT" },
      ...["ai_turns", "ai_usable_preferences", "ai_usable_wishes", "ai_wishes", "chat_events", "memberships", "preferences", "users"].map((name) => ({ name, may: expect.any(String) })),
    ]);
    for (const table of ["users", "chat_events", "memberships", "preferences", "ai_turns", "ai_wishes", "ai_consents", "ai_switches", "ai_notice_versions"]) {
      expect((await tables("sync_ai_owner")).find((t) => t.name === table)?.may, table).toBe("SELECT");
    }
    const columns = async (table: string) => (await rows<{ a: string }>(
      `SELECT attname AS a FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped
          AND has_column_privilege('sync_ai_owner', attrelid, attnum, 'SELECT') ORDER BY 1`, [table])).map((r) => r.a);
    expect(await columns("users")).toEqual(["id", "username"]);
    expect(await columns("chat_events")).toEqual(["actor", "group_id", "id", "kind", "occurred_at", "payload", "seq"]);
  });

  it("every read function runs with its owner's rights on a fixed search path and builds no statement from input", async () => {
    const found = await rows<{ proname: string; prosecdef: boolean; owner: string; config: string[]; prosrc: string }>(
      `SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS config, p.prosrc FROM pg_proc p
        WHERE has_function_privilege('sync_ai', p.oid, 'EXECUTE') AND p.proname LIKE 'ai\\_%'`);
    expect(found).toHaveLength(READS.length);
    for (const f of found) {
      expect([f.proname, f.prosecdef, f.owner]).toEqual([f.proname, true, "sync_ai_owner"]);
      expect(f.config, f.proname).toContain("search_path=public, pg_temp");
      expect(f.prosrc, f.proname).not.toMatch(/\bEXECUTE\b/i);
    }
  });

  it("whatever is made later starts closed", async () => {
    await db.pool.query("CREATE TABLE later (x int); CREATE SEQUENCE later_seq; CREATE FUNCTION later_read() RETURNS int LANGUAGE sql AS 'SELECT 1'");
    expect(await tables("sync_ai")).toEqual([]);
    expect(await sequences("sync_ai")).toEqual([]);
    expect(await functions("sync_ai")).toEqual(READS);
    await db.pool.query("DROP TABLE later; DROP SEQUENCE later_seq; DROP FUNCTION later_read()");
  });

  it("61: signed in with its own password it is refused by every table, and cannot take another role", async () => {
    const password = randomBytes(24).toString("hex");
    await db.pool.query(`ALTER ROLE sync_ai PASSWORD '${password}'`);
    const url = new URL(db.url);
    url.username = "sync_ai";
    url.password = password;
    const reader = createPool(url.href);
    try {
      expect((await reader.query("SELECT current_user AS u, session_user AS s")).rows).toEqual([{ u: "sync_ai", s: "sync_ai" }]);
      const all = await rows<{ name: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE ${OURS} AND c.relkind IN ('r', 'v', 'm', 'p', 'f')`);
      expect(all.length).toBeGreaterThan(40);
      for (const { name } of all) await expect(reader.query(`SELECT * FROM ${name} LIMIT 1`), name).rejects.toThrow(/permission denied/);
      for (const role of ["sync_ai_owner", "sync"]) await expect(reader.query(`SET ROLE ${role}`), role).rejects.toThrow(/permission denied/);
      await expect(reader.query("SELECT ai_finish(gen_random_uuid(), null)")).rejects.toThrow(/permission denied/);
      await expect(reader.query("SELECT ai_reads_ok(gen_random_uuid(), 'GROUP', gen_random_uuid(), gen_random_uuid(), false)")).rejects.toThrow(/permission denied/);
      expect((await reader.query("SELECT * FROM ai_recent_chat(gen_random_uuid())")).rows).toEqual([]);
    } finally {
      await reader.end();
      await db.pool.query("ALTER ROLE sync_ai PASSWORD NULL");
    }
  });

  it("the migration holds no password", () => {
    const sql = readFileSync(new URL("../../../infra/migrations/0036_ai.sql", import.meta.url), "utf8");
    const statements = sql.split("\n").filter((line) => !line.startsWith("--")).join("\n");
    expect(statements).not.toMatch(/PASSWORD/i);
  });
});
