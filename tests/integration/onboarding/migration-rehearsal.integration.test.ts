/**
 * O-A55: the sign-in migrations over a full set of old rows. The rows are those the whole app writes for a group, its
 * members, their money and a business (the tenancy world), moved into a database that stops before 0029 and then
 * migrated. Passkeys are the software authenticator's (EMULATOR), and the chain is the fixture that holds their accounts.
 */
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { composePorts } from "../../../apps/api/src/compose.ts";
import { call, testServer } from "../../../apps/api/test/support.ts";
import { createPool, migrate, type Pool } from "../../../packages/ledger/src/index.ts";
import { ORIGIN, signInRequest, sponsorSigner, type Http } from "../identity-api/support.ts";
import { createWorld, type World } from "../tenancy/world.ts";
import { testDatabaseUrl } from "../../../packages/ledger/test/url.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });

const ADMIN = testDatabaseUrl();
const migrations = fileURLToPath(new URL("../../../infra/migrations/", import.meta.url));
const supervisor = fileURLToPath(new URL("../../../packages/supervisor/migrations/", import.meta.url));
/** 0029 and whatever has been added since. */
const fresh = (file: string) => file >= "0029";
const newer = readdirSync(migrations).filter((f) => f.endsWith(".sql") && fresh(f)).sort();

/** What a person would miss, or be locked out by. Each must have rows in the rehearsal. */
const REQUIRED = [
  "users", "credentials", "sessions", "groups", "memberships", "chat_events", "contacts", "direct_chats", "direct_messages",
  "invite_links", "group_invitations", "mandates", "businesses", "business_roles", "invoices", "invoice_links", "invoice_payments",
  "wallet_bindings", "payment_intents", "payment_requests", "transfer_receipts", "deposit_intents", "recurring_buys",
];

let w: World;
let old: Pool;
let name: string;
const admin = createPool(ADMIN);
const directory = mkdtempSync(join(tmpdir(), "sync-old-migrations-"));
/** Every old table's columns, and every old row as text. */
let columns: Map<string, string[]>;
let before: Record<string, string[]>;

const rows = async (pool: Pool) => Object.fromEntries(await Promise.all([...columns].map(async ([table, list]) =>
  [table, (await pool.query<{ r: string }>(`SELECT t::text r FROM (SELECT ${list.map((c) => `"${c}"`).join(",")} FROM "${table}") t ORDER BY 1`)).rows.map((x) => x.r)])));

beforeAll(async () => {
  w = await createWorld();
  name = `sync_rehearsal_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN);
  url.pathname = `/${name}`;
  old = createPool(url.href);
  for (const file of readdirSync(migrations).filter((f) => !fresh(f))) cpSync(join(migrations, file), join(directory, file));
  await migrate(old, directory);
  await migrate(old, supervisor);

  const found = await old.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND is_generated = 'NEVER'
       AND table_name <> 'schema_migrations' ORDER BY table_name, ordinal_position`);
  columns = new Map();
  for (const { table_name: table, column_name: column } of found.rows) columns.set(table, [...columns.get(table) ?? [], column]);

  // Copied as they are, with keys and triggers set aside so that the order of tables does not matter.
  const db = await old.connect();
  try {
    await db.query("SET session_replication_role = replica");
    for (const [table, list] of columns) {
      const source = (await w.pool.query<{ all: string }>(`SELECT coalesce(json_agg(t), '[]')::text AS all FROM "${table}" t`)).rows[0]!.all;
      const names = list.map((c) => `"${c}"`).join(",");
      // Some migrations seed rows of their own.
      await db.query(`DELETE FROM "${table}"`);
      await db.query(`INSERT INTO "${table}" (${names}) OVERRIDING SYSTEM VALUE SELECT ${names} FROM json_populate_recordset(NULL::"${table}", $1)`, [source]);
    }
    await db.query("SET session_replication_role = origin");
  } finally {
    db.release();
  }
  before = await rows(old);
});

afterAll(async () => {
  await old?.end();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
  rmSync(directory, { recursive: true, force: true });
  await w?.close();
});

describe("an old database taken through the sign-in migrations", () => {
  it("starts from realistic old rows, without the new tables or columns", async () => {
    expect(REQUIRED.filter((table) => !before[table]?.length)).toEqual([]);
    expect(before.users!.length).toBeGreaterThan(5);
    expect((await old.query("SELECT count(*)::int n FROM users WHERE smart_account IS NOT NULL")).rows[0].n).toBeGreaterThan(3);
    expect((await old.query("SELECT to_regclass('login_methods') AS t")).rows[0].t).toBeNull();
  });

  it("leaves every old row, id, name, address, credential and link as it was", async () => {
    expect(newer[0]).toBe("0029_sign_in_methods.sql");
    expect(await migrate(old)).toEqual(newer);
    expect(await rows(old)).toEqual(before);
    expect((await old.query("SELECT DISTINCT method FROM sessions")).rows).toEqual([{ method: "PASSKEY" }]);
    expect((await old.query("SELECT count(*)::int n FROM login_methods")).rows[0].n).toBe(0);
  });

  it("signs an old member in with the same passkey, to the same account and the same things", async () => {
    const { ports } = composePorts({ pool: old, client: w.chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 } });
    const app = await testServer(old, { ports });
    try {
      const http: Http = async (cookie, method, path, body) => {
        const response = await call(app, null, method, path, body, cookie ? { cookie } : {});
        return { status: response.statusCode, body: response.json(), cookie: String(response.headers["set-cookie"] ?? "").split(";")[0] || null };
      };
      const signedIn = await http(null, "POST", "/v1/auth/verify", await signInRequest(http, w.alice.device, w.alice.passkey));
      expect([signedIn.status, signedIn.body.user?.id]).toEqual([200, w.alice.id]);

      // The new session and the one from before the migration both open the same account, people, chats and groups.
      for (const path of ["/v1/account", "/v1/account/passkeys", "/v1/me", "/v1/people", `/v1/chats/${w.chatId}/messages`, "/v1/groups", `/v1/groups/${w.groupId}`, `/v1/groups/${w.groupId}/messages`]) {
        const then = await call(w.app, w.alice, "GET", path);
        const now = await http(signedIn.cookie, "GET", path);
        expect([path, then.statusCode, now.status]).toEqual([path, 200, 200]);
        if (!path.startsWith("/v1/account")) expect(now.body, path).toEqual(then.json());
        expect((await call(app, w.alice, "GET", path)).statusCode, `old session ${path}`).toBe(200);
      }
      expect((await http(signedIn.cookie, "GET", "/v1/account")).body.smartAccount).toBe((await call(w.app, w.alice, "GET", "/v1/account")).json().smartAccount);
      expect((await old.query("SELECT count(*)::int n FROM users")).rows[0].n).toBe(before.users!.length);
    } finally {
      await app.close();
    }
  });
});
