/** 0019 applied to a temporary database that holds the old schema with rows in it. */
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, migrate, type Pool } from "../../../packages/ledger/src/index.ts";
import { ASSET_REGISTRY_VERSION, ASSETS } from "../../../packages/registry/src/index.ts";
import { changed, digest } from "../../../scripts/lib/schema-digest.ts";
import { testDatabaseUrl } from "../../../packages/ledger/test/url.ts";

const ADMIN = testDatabaseUrl();
const source = fileURLToPath(new URL("../../../infra/migrations/", import.meta.url));
const name = `sync_test_${randomBytes(6).toString("hex")}`;
const directory = mkdtempSync(join(tmpdir(), "sync-migrations-"));
let admin: Pool;
let pool: Pool;
const [alice, bob, group, chat] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
const hex = (c: string) => c.repeat(64);

beforeAll(async () => {
  admin = createPool(ADMIN);
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN);
  url.pathname = `/${name}`;
  pool = createPool(url.href);
  for (const file of readdirSync(source).filter((f) => f < "0019")) cpSync(join(source, file), join(directory, file));
  await migrate(pool, directory);

  await pool.query("INSERT INTO users (id, display_name, network_id, smart_account, username) VALUES ($1,'Alice',$3,$4,'alice'), ($2,'Bob',$3,NULL,NULL)",
    [alice, bob, hex("a"), `C${"A".repeat(55)}`]);
  await pool.query(`INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role, sign_count, approved_by) VALUES
    ('owner', $1, '\\x04aa', 'PLATFORM', 'OWNER', 7, NULL), ('spare', $1, '\\x04bb', 'PLATFORM', 'RECOVERY', 0, 'owner')`, [alice]);
  await pool.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [hex("b"), alice]);
  await pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'Old group', $3)", [group, hex("c"), alice]);
  await pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'CREATOR','ACTIVE'), ($1,$3,'MEMBER','ACTIVE')", [group, alice, bob]);
  await pool.query("INSERT INTO chat_events (id, group_id, seq, kind, actor, payload) VALUES ($1,$2,1,'MESSAGE',$3,'{\"text\":\"hello\"}')", [randomUUID(), group, alice]);
  await pool.query("UPDATE groups SET next_seq = 2 WHERE id = $1", [group]);
  await pool.query("INSERT INTO deposit_intents (id, group_id, user_id, route, expected_atoms, min_shares, mandate_hash, state, body, expires_at) VALUES ($1,$2,$3,'NATIVE',10000000,1,$4,'CREDITED','{}',now())",
    [hex("d"), group, alice, hex("e")]);
  await pool.query("INSERT INTO executions (id, action_key, group_id, kind, state, tx_hash, expected) VALUES ($1,'k',$2,'DEPOSIT','CONFIRMED',$3,'{}')", [randomUUID(), group, hex("f")]);
  await pool.query("INSERT INTO contacts (a, b) VALUES (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid))", [alice, bob]);
  await pool.query("INSERT INTO direct_chats (id, a, b) VALUES ($1, least($2::uuid,$3::uuid), greatest($2::uuid,$3::uuid))", [chat, alice, bob]);
  await pool.query("INSERT INTO direct_messages (chat_id, seq, id, sender, body, client_key) VALUES ($1,1,$2,$3,'hi','k')", [chat, randomUUID(), alice]);
}, 60_000);
afterAll(async () => {
  await pool.end();
  while ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name])).rowCount) await new Promise((done) => setTimeout(done, 20));
  await admin.query(`DROP DATABASE ${name}`);
  await admin.end();
  rmSync(directory, { recursive: true, force: true });
}, 60_000);

describe("P19-T06 the wallet migration", () => {
  it("gives up rather than queueing behind a lock, and changes nothing", async () => {
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE credentials IN ROW EXCLUSIVE MODE");
      await expect(migrate(pool, source.replace(/\/$/, ""))).rejects.toThrow(/lock timeout/);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect((await pool.query("SELECT to_regclass('wallet_bindings') AS t")).rows).toEqual([{ t: null }]);
  }, 20_000);

  it("adds tables and one audit trigger, and leaves every old row and column as it was", async () => {
    const before = await digest(pool);
    // Up to this migration only, so that later ones do not count as its changes.
    cpSync(join(source, "0019_wallets.sql"), join(directory, "0019_wallets.sql"));
    expect(await migrate(pool, directory)).toEqual(["0019_wallets.sql"]);
    const after = await digest(pool);
    expect(changed(before, after)).toEqual({
      rows: [], shape: [], triggers: ["public.credentials: credentials_audit"],
      created: ["public.activation_grants", "public.chain_asset_registry", "public.credential_events", "public.sponsor_budget_entries",
        "public.wallet_binding_events", "public.wallet_bindings", "public.wallet_challenges"],
    });
    // Nobody is marked verified or given anything by the migration itself.
    for (const table of ["wallet_bindings", "activation_grants", "sponsor_budget_entries", "credential_events"]) {
      expect([table, after.tables[`public.${table}`]!.rows]).toEqual([table, 0]);
    }
  });

  it("holds the registry the code holds, and keeps it and the audit unchangeable", async () => {
    const { rows } = await pool.query("SELECT * FROM chain_asset_registry ORDER BY symbol DESC");
    expect(rows).toEqual(ASSETS.map((a) => ({
      registry_version: ASSET_REGISTRY_VERSION, asset_id: a.id, network_id: a.networkId, epoch: a.epoch, symbol: a.symbol, kind: a.kind,
      issuer: a.issuer ?? null, contract: a.contract, decimals: a.decimals,
    })));
    await expect(pool.query("UPDATE chain_asset_registry SET contract = 'x'")).rejects.toThrow(/immutable/);
    await pool.query("UPDATE credentials SET revoked_at = now(), removed_at = now() WHERE credential_id = 'spare'");
    await pool.query("UPDATE credentials SET sign_count = 8 WHERE credential_id = 'owner'");
    await pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ('new', $1, '\\x04cc', 'PLATFORM', 'OWNER')", [bob]);
    expect((await pool.query("SELECT credential_id, event FROM credential_events ORDER BY id")).rows)
      .toEqual([{ credential_id: "spare", event: "REMOVED" }, { credential_id: "new", event: "ENROLLED" }]);
    await expect(pool.query("DELETE FROM credential_events")).rejects.toThrow(/immutable/);
  });

  it("refuses bindings that would give an outside wallet authority or a second member the same account", async () => {
    const insert = (user: string, address: string, kind: string, proof: string, capabilities: string[]) => pool.query(
      `INSERT INTO wallet_bindings (id, user_id, network_id, epoch, address, kind, proof_type, proof_hash, status, capabilities, checked_at)
       VALUES ($1,$2,$3,'1',$4,$5,$6,$3,'VERIFIED',$7,now())`, [randomUUID(), user, hex("a"), address, kind, proof, capabilities]);
    const g = `G${"A".repeat(55)}`;
    for (const power of ["SIGN_IN", "RECOVERY", "ACCOUNT_AUTHORITY"]) {
      await expect(insert(alice, g, "CLASSIC_G", "SEP53_MESSAGE", ["FUNDING_SOURCE", power])).rejects.toThrow(/check constraint/);
    }
    await insert(alice, g, "CLASSIC_G", "SEP53_MESSAGE", ["FUNDING_SOURCE"]);
    await insert(bob, g, "CLASSIC_G", "SEP53_MESSAGE", ["FUNDING_SOURCE"]);
    const c = `C${"B".repeat(55)}`;
    await insert(alice, c, "SYNC_ACCOUNT", "ONCHAIN_RULES", ["ACCOUNT"]);
    await expect(insert(bob, c, "SYNC_ACCOUNT", "ONCHAIN_RULES", ["ACCOUNT"])).rejects.toThrow(/wallet_bindings_account_owner/);
    await expect(insert(alice, `C${"D".repeat(55)}`, "SYNC_ACCOUNT", "ONCHAIN_RULES", ["ACCOUNT"])).rejects.toThrow(/wallet_bindings_account/);
  });
});
