/** 0003 applied to a temporary database that already holds rows written the old way. */
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChallengeStore } from "../../../packages/identity/src/index.ts";
import { createPool, migrate, type Pool } from "../../../packages/ledger/src/index.ts";
import { testDatabaseUrl } from "../../../packages/ledger/test/url.ts";

const ADMIN = testDatabaseUrl();
const source = fileURLToPath(new URL("../../../infra/migrations/", import.meta.url));
const name = `sync_test_${randomBytes(6).toString("hex")}`;
const directory = mkdtempSync(join(tmpdir(), "sync-migrations-"));
let admin: Pool;
let pool: Pool;

beforeAll(async () => {
  admin = createPool(ADMIN);
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN);
  url.pathname = `/${name}`;
  pool = createPool(url.href);
  for (const file of ["0001_init.sql", "0002_api.sql"]) cpSync(join(source, file), join(directory, file));
  await migrate(pool, directory);
}, 60_000);
afterAll(async () => {
  await pool.end();
  // Closed sockets take a moment to leave the server, and forcing the drop would race them.
  while ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name])).rowCount) await new Promise((done) => setTimeout(done, 20));
  await admin.query(`DROP DATABASE ${name}`);
  await admin.end();
  rmSync(directory, { recursive: true, force: true });
}, 60_000);

describe("0003_identity", () => {
  it("moves each credential's highest counter and keeps enforcing it", async () => {
    const user = randomUUID();
    await pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'Old', $2)", [user, "a".repeat(64)]);
    for (const id of ["cred_A-1", "cred_B", "cred_zero"]) {
      await pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1, $2, '\\x04', 'EMULATOR', 'OWNER')", [id, user]);
    }
    const challenge = (purpose: string) => pool.query(
      "INSERT INTO challenges (id, challenge, purpose, origin, rp_id, expires_at, consumed_at) VALUES ($1, $2, $3, 'o', 'r', now(), now())",
      [randomUUID(), randomBytes(32), purpose]);
    // 9 and 10 sort the other way round as text.
    for (const purpose of ["COUNTER:cred_A-1:9", "COUNTER:cred_A-1:10", "COUNTER:cred_B:4294967295", "COUNTER:gone:3", "LOGIN", "REGISTER:COUNTER:cred_zero:5"]) await challenge(purpose);

    expect(await migrate(pool, source.replace(/\/$/, ""))).toEqual(["0003_identity.sql", "0004_wiring.sql", "0005_hardening.sql", "0006_redemptions.sql", "0007_redact_execution_errors.sql", "0008_signed_bytes.sql", "0009_money_cards.sql",
      "0010_research_purse.sql", "0011_research_session.sql", "0012_agent_run_data_class.sql", "0013_tx_state_detail.sql", "0014_recurring_buys.sql", "0015_passkey_proof.sql", "0016_people.sql", "0017_people_limits.sql", "0018_hold_count.sql",
      "0019_wallets.sql", "0020_payment_intents.sql", "0021_approval_nonces.sql", "0022_payment_requests.sql", "0023_invoices.sql", "0024_asset_groups.sql", "0025_bridge_arrivals.sql", "0026_storage_upkeep.sql", "0027_wallet_sends.sql", "0028_one_account_address.sql", "0029_sign_in_methods.sql", "0030_business_step_ups.sql", "0031_group_holds.sql", "0032_session_passkey.sql", "0033_worker_passes.sql", "0034_operator_reviews.sql", "0035_leave_and_erase.sql", "0036_ai.sql", "0037_tx_state_people.sql", "0038_tx_state_amounts.sql", "0039_passkey_notices.sql", "0040_ai_only_after_the_yes.sql", "0041_market_records.sql", "0042_watch.sql", "0043_ai_drafts.sql", "0044_account_closing.sql", "0045_ai_wishes_marks.sql", "0046_ai_notice_without_a_name.sql", "0047_exit_check.sql", "0048_private.sql", "0049_private_member.sql", "0050_private_address_calls.sql", "0051_private_deposit_time.sql", "0052_goals.sql", "0053_euro_groups.sql", "0054_alerts.sql", "0055_departures.sql", "0056_split_bills.sql", "0057_lending_pool_left.sql", "0058_group_chain_deposits.sql"]);
    expect((await pool.query("SELECT credential_id, sign_count FROM credentials ORDER BY credential_id")).rows).toEqual([
      { credential_id: "cred_A-1", sign_count: "10" }, { credential_id: "cred_B", sign_count: "4294967295" }, { credential_id: "cred_zero", sign_count: "0" },
    ]);
    expect((await pool.query("SELECT purpose FROM challenges ORDER BY purpose")).rows.map((r) => r.purpose))
      .toEqual(["CONSUMED", "CONSUMED", "CONSUMED", "COUNTER:gone:3", "LOGIN", "REGISTER:COUNTER:cred_zero:5"]);

    const store = createChallengeStore(pool);
    expect(await store.recordCounter("cred_A-1", 10)).toBe(false);
    expect(await store.recordCounter("cred_A-1", 0)).toBe(false);
    expect(await store.recordCounter("cred_A-1", 11)).toBe(true);
    expect(await store.recordCounter("cred_zero", 0)).toBe(true);
    const racing = await Promise.all([store.recordCounter("cred_zero", 7), store.recordCounter("cred_zero", 7)]);
    expect(racing.filter(Boolean)).toHaveLength(1);
  });
});

describe("0046_ai_notice_without_a_name", () => {
  it("ends every yes to an older notice, asks again, and leaves an off off", async () => {
    const dbName = `sync_test_${randomBytes(6).toString("hex")}`;
    const dir = mkdtempSync(join(tmpdir(), "sync-mig-0046-"));
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN);
    url.pathname = `/${dbName}`;
    const p = createPool(url.href);
    try {
      for (const file of (await import("node:fs")).readdirSync(source).filter((f) => f.endsWith(".sql") && f <= "0045_ai_wishes_marks.sql").sort()) {
        cpSync(join(source, file), join(dir, file));
      }
      await migrate(p, dir);
      const [yes, no, group] = [randomUUID(), randomUUID(), randomUUID()];
      for (const [i, id] of [yes, no].entries()) await p.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, $2, $3)", [id, `Existing ${i}`, "c".repeat(64)]);
      await p.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'Older', $3)", [group, "d".repeat(64), yes]);
      await p.query("INSERT INTO memberships (group_id, user_id, role, status, joined_at) VALUES ($1, $2, 'MEMBER', 'ACTIVE', now() - interval '1 day')", [group, yes]);
      await p.query("INSERT INTO ai_consents (group_id, user_id, notice_version) VALUES ($1, $2, 2)", [group, yes]);
      await p.query("INSERT INTO ai_switches (scope, scope_id, is_on, reason, notice_version) VALUES ('PERSON', $1, true, 'MEMBER', 1), ('PERSON', $2, false, 'MEMBER', NULL)", [yes, no]);
      const read = async (view: string) => (await p.query(`SELECT user_id FROM ${view}`)).rows.map((r) => r.user_id);
      expect([await read("ai_speakers"), await read("ai_person_on")]).toEqual([[yes], [yes]]);

      cpSync(join(source, "0046_ai_notice_without_a_name.sql"), join(dir, "0046_ai_notice_without_a_name.sql"));
      expect(await migrate(p, dir)).toEqual(["0046_ai_notice_without_a_name.sql"]);
      expect([await read("ai_speakers"), await read("ai_person_on")]).toEqual([[], []]);
      expect((await p.query("SELECT notice_version, revoked_reason, revoked_at IS NOT NULL AS ended FROM ai_consents")).rows).toEqual([{ notice_version: 2, revoked_reason: "NOTICE", ended: true }]);
      expect((await p.query("SELECT is_on FROM ai_switches WHERE scope_id = $1", [no])).rows).toEqual([{ is_on: false }]);

      await p.query("INSERT INTO ai_consents (group_id, user_id, notice_version) VALUES ($1, $2, 3)", [group, yes]);
      expect(await read("ai_speakers")).toEqual([yes]);
    } finally {
      await p.end();
      await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("0057_lending_pool_left", () => {
  it("holds no pool back from a group that was there before it", async () => {
    const dbName = `sync_test_${randomBytes(6).toString("hex")}`;
    const dir = mkdtempSync(join(tmpdir(), "sync-mig-0057-"));
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN);
    url.pathname = `/${dbName}`;
    const p = createPool(url.href);
    try {
      for (const file of (await import("node:fs")).readdirSync(source).filter((f) => f.endsWith(".sql") && f <= "0052_goals.sql").sort()) {
        cpSync(join(source, file), join(dir, file));
      }
      await migrate(p, dir);
      const [user, group] = [randomUUID(), randomUUID()];
      await p.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'Existing', $2)", [user, "c".repeat(64)]);
      await p.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'Older', $3)", [group, "d".repeat(64), user]);

      cpSync(join(source, "0057_lending_pool_left.sql"), join(dir, "0057_lending_pool_left.sql"));
      expect(await migrate(p, dir)).toEqual(["0057_lending_pool_left.sql"]);
      // The agent holds back only a pool this table names, so every pool of an older group is open as before.
      expect((await p.query("SELECT pool FROM lending_pool_left")).rows).toEqual([]);
      expect((await p.query("SELECT name FROM groups WHERE id = $1", [group])).rows).toEqual([{ name: "Older" }]);
    } finally {
      await p.end();
      await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("0031_group_holds", () => {
  it("adds an empty, constrained column beside groups that already exist", async () => {
    const dbName = `sync_test_${randomBytes(6).toString("hex")}`;
    const dir = mkdtempSync(join(tmpdir(), "sync-mig-0031-"));
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN);
    url.pathname = `/${dbName}`;
    const p = createPool(url.href);
    try {
      for (const file of (await import("node:fs")).readdirSync(source).filter((f) => f.endsWith(".sql") && f <= "0030_business_step_ups.sql").sort()) {
        cpSync(join(source, file), join(dir, file));
      }
      await migrate(p, dir);
      const [user, group] = [randomUUID(), randomUUID()];
      await p.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'Existing', $2)", [user, "c".repeat(64)]);
      await p.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'Older', $3)", [group, "d".repeat(64), user]);

      cpSync(join(source, "0031_group_holds.sql"), join(dir, "0031_group_holds.sql"));
      expect(await migrate(p, dir)).toEqual(["0031_group_holds.sql"]);
      expect((await p.query("SELECT name, intended_holds FROM groups")).rows).toEqual([{ name: "Older", intended_holds: null }]);
      await p.query("UPDATE groups SET intended_holds = 'XLM_ONLY' WHERE id = $1", [group]);
      await expect(p.query("UPDATE groups SET intended_holds = 'EURC' WHERE id = $1", [group])).rejects.toThrow(/check constraint/);
    } finally {
      await p.end();
      await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("0030_business_step_ups", () => {
  it("widens the step_ups action constraint over existing rows without rewriting them", async () => {
    const dbName = `sync_test_${randomBytes(6).toString("hex")}`;
    const dir = mkdtempSync(join(tmpdir(), "sync-mig-0030-"));
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN);
    url.pathname = `/${dbName}`;
    const p = createPool(url.href);
    try {
      for (const file of (await import("node:fs")).readdirSync(source).filter((f) => f.endsWith(".sql") && f <= "0029_sign_in_methods.sql").sort()) {
        cpSync(join(source, file), join(dir, file));
      }
      await migrate(p, dir);
      const user = randomUUID();
      const existingId = randomUUID();
      const target = "a".repeat(64);
      const sessionHash = "b".repeat(64);
      await p.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'Existing', $2)", [user, "c".repeat(64)]);
      await p.query(
        "INSERT INTO step_ups (id, user_id, session_hash, action, target, proof, expires_at) VALUES ($1,$2,$3,'LINK_EMAIL',$4,'EMAIL',now() + interval '5 minutes')",
        [existingId, user, sessionHash, target],
      );
      await expect(p.query(
        "INSERT INTO step_ups (id, user_id, session_hash, action, target, proof, expires_at) VALUES ($1,$2,$3,'BUSINESS_ROLES',$4,'PASSKEY',now() + interval '5 minutes')",
        [randomUUID(), user, sessionHash, target],
      )).rejects.toThrow(/check/i);

      cpSync(join(source, "0030_business_step_ups.sql"), join(dir, "0030_business_step_ups.sql"));
      expect(await migrate(p, dir)).toEqual(["0030_business_step_ups.sql"]);

      const kept = (await p.query("SELECT id, user_id, session_hash, action, target, proof, used_at FROM step_ups WHERE id = $1", [existingId])).rows;
      expect(kept).toEqual([{ id: existingId, user_id: user, session_hash: sessionHash, action: "LINK_EMAIL", target, proof: "EMAIL", used_at: null }]);
      for (const action of ["BUSINESS_ROLES", "BUSINESS_RECEIVING"]) {
        await p.query(
          "INSERT INTO step_ups (id, user_id, session_hash, action, target, proof, expires_at) VALUES ($1,$2,$3,$4,$5,'PASSKEY',now() + interval '5 minutes')",
          [randomUUID(), user, sessionHash, action, target],
        );
      }
      await expect(p.query(
        "INSERT INTO step_ups (id, user_id, session_hash, action, target, proof, expires_at) VALUES ($1,$2,$3,'BOGUS',$4,'PASSKEY',now() + interval '5 minutes')",
        [randomUUID(), user, sessionHash, target],
      )).rejects.toThrow(/check/i);
    } finally {
      await p.end();
      while ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [dbName])).rowCount) await new Promise((done) => setTimeout(done, 20));
      await admin.query(`DROP DATABASE ${dbName}`);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
