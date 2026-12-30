/**
 * The Postgres store against a throwaway database (created and dropped here), with the fixture ledger in place of
 * the chain. Nothing reaches a network.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { Keypair, type rpc, type Transaction } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool, type Pool } from "../../ledger/src/index.ts";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import {
  createPostgresUpkeepStore, createUpkeepRunner, DEFAULT_UPKEEP_CONFIG, loadInventoryRows, runUpkeep,
  type UpkeepConfig, type UpkeepTransport,
} from "../src/index.ts";
import { instance } from "../src/keys.ts";
import { contractId } from "./fixture-ledger.ts";
import { config, ids, NOW, rows, setup, sharedCode, SOURCE, SOURCE_KEY } from "./upkeep-world.ts";

let database: Awaited<ReturnType<typeof temporaryDatabase>>;
let pool: Pool;
/** A second process: its own connections, the same database. */
let other: Pool;

beforeAll(async () => {
  database = await temporaryDatabase();
  pool = database.pool;
  other = createPool(database.url);
});
afterAll(async () => {
  await other.end();
  await database.drop();
});
beforeEach(async () => {
  await pool.query("TRUNCATE storage_upkeep_lock, storage_upkeep_sends, storage_upkeep_entries, storage_upkeep_runs RESTART IDENTITY");
});

const answer = (status: string, latest = 1_000, oldest = 0) =>
  ({ status, latestLedgerCloseTime: latest, oldestLedgerCloseTime: oldest }) as unknown as rpc.Api.GetTransactionResponse;
const sends = async () => (await pool.query<{ state: string; stroops: string; tx_hash: string }>(
  "SELECT state, stroops::text AS stroops, tx_hash FROM storage_upkeep_sends ORDER BY id")).rows;
const sendRow = (txHash: string, stroops = 500n, maxTime = 1_000) => ({
  txHash, source: SOURCE, kind: "extend" as const, labels: ["router instance"], keyIds: [instance(ids.router, "x").id],
  xdr: "AAAA", stroops, maxTime,
});

describe("Postgres upkeep store", () => {
  it("gives the lease to one of two workers and hands it over only once it ends", async () => {
    const [a, b] = [createPostgresUpkeepStore(pool), createPostgresUpkeepStore(other)];
    const [one, two] = [randomUUID(), randomUUID()];
    const got = await Promise.all([a.acquireLock(one, 60, NOW), b.acquireLock(two, 60, NOW)]);
    expect(got.filter(Boolean)).toHaveLength(1);
    const [holder, waiting, held, waits] = got[0] ? [a, b, one, two] : [b, a, two, one];
    expect(await waiting.renewLock(waits, 60, NOW)).toBe(false);
    const later = new Date(NOW.getTime() + 61_000);
    expect(await waiting.acquireLock(waits, 60, later)).toBe(true);
    // The first holder finds out before it sends anything.
    expect(await holder.renewLock(held, 60, later)).toBe(false);
    await holder.releaseLock(held);
    expect(await waiting.renewLock(waits, 60, later)).toBe(true);
  });

  it("lets only one of two runners send", async () => {
    const s = setup(10);
    const options = {
      env: { STORAGE_UPKEEP_ENABLED: "true", STORAGE_UPKEEP_SEND: "true", STORAGE_UPKEEP_SOURCE: SOURCE, STORAGE_UPKEEP_CONFIRM_ATTEMPTS: "1" },
      overrides: { contracts: config().contracts, extraContracts: config().extraContracts, sharedCode, nativeSac: ids.token, forbiddenSources: [], includeMoney: false },
      server: s.server, inventoryRows: async () => rows(), transport: s.deps.transport!,
      wait: async () => {}, now: () => NOW, signer: SOURCE_KEY, limits: s.deps.limits!,
    };
    const [ra, rb] = await Promise.all([createUpkeepRunner(pool, options).step(), createUpkeepRunner(other, options).step()]);
    expect([ra.status, rb.status].sort()).toEqual(["OK", "SKIPPED"]);
    expect(s.sent).toHaveLength(1);
    expect(await sends()).toMatchObject([{ state: "CONFIRMED" }]);
  });

  it("reconciles a lost reply by hash after a restart and never sends twice", async () => {
    let applied = false;
    const s = setup(10, { getTransaction: async () => answer(applied ? "SUCCESS" : "NOT_FOUND") });
    const carried: Transaction[] = [];
    // The node takes the transaction, the reply never arrives.
    const lost: UpkeepTransport = { send: async (_server, tx) => { carried.push(tx); throw new Error("socket hang up"); } };
    const first = await runUpkeep(config({ send: true }), { ...s.deps, store: createPostgresUpkeepStore(pool), transport: lost, signer: SOURCE_KEY });
    expect(first.alarms).toContain("PENDING_UNKNOWN");
    expect(await sends()).toMatchObject([{ state: "PENDING", tx_hash: Buffer.from(carried[0]!.hash()).toString("hex") }]);

    const restarted = { ...s.deps, store: createPostgresUpkeepStore(other), transport: lost, signer: SOURCE_KEY };
    const second = await runUpkeep(config({ send: true }), restarted);
    expect(second.alarms).toContain("PENDING_UNKNOWN");
    expect(carried).toHaveLength(1);

    applied = true;
    for (const stored of s.ledger.entries.values()) stored.liveUntil = 10_000_000;
    const third = await runUpkeep(config({ send: true }), restarted);
    expect(third.sent).toHaveLength(0);
    expect(carried).toHaveLength(1);
    expect(await sends()).toMatchObject([{ state: "CONFIRMED" }]);
  });

  it("counts a send whose outcome can no longer be known as spent, says so, and goes on", async () => {
    // The node's history starts long after the time limit of the old send.
    const old = randomBytes(32).toString("hex");
    const s = setup(10, { getTransaction: async (hash) => (hash === old ? answer("NOT_FOUND", 900_000, 800_000) : answer("SUCCESS")) });
    const store = createPostgresUpkeepStore(pool);
    await store.startSend(sendRow(old, 500n), NOW);
    const result = await runUpkeep(config({ send: true }), { ...s.deps, store, signer: SOURCE_KEY });
    expect(result.alarms).toContain("OUTCOME_UNKNOWN");
    expect(result.sent.length).toBeGreaterThan(0);
    expect((await sends())[0]).toMatchObject({ state: "UNKNOWN_OUTCOME", stroops: "500" });
    expect(await store.spendSince(new Date("2026-12-24T00:00:00Z"))).toBe(500n + result.spentStroops);
  });

  it("keeps the daily and monthly ceilings across a restart", async () => {
    const s = setup(10);
    await createPostgresUpkeepStore(pool).startSend(sendRow(randomBytes(32).toString("hex"), 1_000n), new Date("2026-12-24T01:00:00Z"));
    await createPostgresUpkeepStore(pool).finishSend((await sends())[0]!.tx_hash, "CONFIRMED", NOW);
    await createPostgresUpkeepStore(pool).startSend(sendRow(randomBytes(32).toString("hex"), 9_000n), new Date("2026-12-02T00:00:00Z"));
    for (const [daily, monthly, alarm] of [[1_000n, 100_000n, "CEILING_DAILY"], [5_000n, 10_000n, "CEILING_MONTHLY"]] as const) {
      const result = await runUpkeep(config({ send: true, dailyCeilingStroops: daily, monthlyCeilingStroops: monthly }),
        { ...s.deps, store: createPostgresUpkeepStore(other), signer: SOURCE_KEY });
      expect(result.alarms).toContain(alarm);
      expect(s.sent).toHaveLength(0);
    }
  });

  it("records runs and entries, plans a failed send last, and reports its health", async () => {
    const s = setup(10, { getTransaction: async () => answer("FAILED") });
    const store = createPostgresUpkeepStore(pool);
    expect(await store.health()).toEqual({ lastGoodRunAt: null, lastRun: null, soonestExit: null, pendingSends: 0 });
    await runUpkeep(config({ send: true }), { ...s.deps, store, signer: SOURCE_KEY });
    expect((await store.failedKeys(new Date(NOW.getTime() - 1000))).length).toBeGreaterThan(0);
    const health = await store.health();
    expect(health.lastRun).toMatchObject({ status: "ALARM", alarm: "TRANSACTION_FAILED" });
    expect(health.soonestExit?.remaining).toBe(10 * 17_280);
    const counted = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM storage_upkeep_entries");
    expect(counted.rows[0]!.n).toBeGreaterThan(20);
  });

  it("stops counting an entry as short-lived once it has been extended", async () => {
    const s = setup(10);
    const store = createPostgresUpkeepStore(pool);
    await runUpkeep(config({ send: true }), { ...s.deps, store, signer: SOURCE_KEY });
    // The 10-day entries were all extended; only the long-lived balances are left to report.
    expect((await store.health()).soonestExit!.remaining).toBe(2_000_000);
    expect((await store.health()).lastGoodRunAt).toEqual(NOW);
  });

  it("writes more entries than one statement carries, the same key twice included", async () => {
    const store = createPostgresUpkeepStore(pool);
    const many = Array.from({ length: 250 }, (_, i) => ({
      ...instance(ids.router, `entry ${i}`), id: `key-${i}`, state: "live" as const, liveUntil: 100 + i, remaining: i, data: null, size: 1,
    }));
    await store.recordEntries([...many, many[0]!], 100, NOW);
    await store.recordEntries(many, 100, NOW);
    expect((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM storage_upkeep_entries")).rows[0]!.n).toBe(250);
    // Not seen for more than a week: gone.
    await store.recordEntries(many.slice(0, 1), 100, new Date(NOW.getTime() + 8 * 86_400_000));
    expect((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM storage_upkeep_entries")).rows[0]!.n).toBe(1);
  });

  it("reads groups, former members, open intents and accounts from the application's tables", async () => {
    const [group, alice, bob] = [randomUUID(), randomUUID(), randomUUID()];
    const hex = () => randomBytes(32).toString("hex");
    const wallet = Keypair.random().publicKey();
    for (const [id, account] of [[alice, ids.member], [bob, ids.funded]] as const) {
      await pool.query("INSERT INTO users (id, display_name, smart_account, network_id) VALUES ($1,'member',$2,$3)", [id, account, hex()]);
    }
    await pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'g',$3)", [group, hex(), alice]);
    await pool.query("INSERT INTO group_contracts (group_id, founders, asset, mandate, authority, vault) VALUES ($1,$2,$3,$4,$5,$6)",
      [group, [wallet], ids.token, ids.mandate1, ids.authority1, ids.vault1]);
    await pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'CREATOR','ACTIVE'),($1,$3,'MEMBER','LEFT')",
      [group, alice, bob]);
    const open = hex();
    await pool.query(
      `INSERT INTO deposit_intents (id, group_id, user_id, route, receiver, expected_atoms, min_shares, mandate_hash, state, body, expires_at)
       VALUES ($1,$2,$3,'CCTP',$4,1,1,$5,'OPEN','{}',now())`, [open, group, alice, ids.empty, hex()]);

    const full: UpkeepConfig = { ...DEFAULT_UPKEEP_CONFIG };
    const found = await loadInventoryRows(pool, full);
    expect(found.groups).toHaveLength(1);
    expect(found.groups[0]!.members).toEqual(expect.arrayContaining([wallet, ids.member, ids.funded]));
    expect(found.groups[0]!.intentIds).toEqual([open]);
    expect(found.receivers).toEqual([{ receiver: ids.empty, asset: ids.token }]);
    expect([...found.accounts].sort()).toEqual([ids.member, ids.funded].sort());
  });

  it("reads coin groups that are ready, everyone who may hold shares, and withdrawals still waiting", async () => {
    const hex = () => randomBytes(32).toString("hex");
    const [alice, bob] = [randomUUID(), randomUUID()];
    const [aliceWallet, bobWallet] = [contractId("coin-alice"), contractId("coin-bob")];
    const founder = Keypair.random().publicKey();
    for (const [id, account] of [[alice, aliceWallet], [bob, bobWallet]] as const) {
      await pool.query("INSERT INTO users (id, display_name, smart_account, network_id) VALUES ($1,'member',$2,$3)", [id, account, hex()]);
    }
    const make = async (name: string, ready: boolean) => {
      const id = randomUUID();
      await pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'g',$3)", [id, hex(), alice]);
      await pool.query(
        `INSERT INTO asset_groups (group_id, mode, base_asset, interface_version, registry_version, usdc, xlm, founders, priced_allowed,
           mandate, authority, vault, mandate_wasm, authority_wasm, vault_wasm, ready_at, created_by)
         VALUES ($1,'MIXED','USDC',1,1,$2,$2,$3,false,$4,$5,$6,$7,$7,$7,$8,$9)`,
        [id, ids.token, [founder], contractId(`${name}-m`), contractId(`${name}-a`), contractId(`${name}-v`), hex(), ready ? NOW : null, alice]);
      return id;
    };
    const group = await make("coin", true);
    await make("unfinished", false);
    await pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'CREATOR','ACTIVE'),($1,$3,'MEMBER','LEFT')", [group, alice, bob]);
    const [open, paid] = [hex(), hex()];
    for (const [id, state] of [[open, "OPEN"], [paid, "PAID"]] as const) {
      await pool.query(
        `INSERT INTO asset_withdrawals (group_id, vault, member, request_id, user_id, shares, min_usdc, min_xlm, deadline, operation_id, state)
         VALUES ($1,$2,$3,$4,$5,5,0,0,2000003600,$6,$7)`, [group, contractId("coin-v"), bobWallet, id, bob, randomUUID(), state]);
    }

    const found = await loadInventoryRows(pool, DEFAULT_UPKEEP_CONFIG);
    expect(found.assetGroups).toEqual([{ groupId: group, vault: contractId("coin-v"), mandate: contractId("coin-m"), authority: contractId("coin-a"),
      members: expect.arrayContaining([founder, aliceWallet, bobWallet]),
      requests: [{ member: bobWallet, id: open }] }]);
    expect(found.totalGroups).toBe(found.groups.length + 1);
  });
});
