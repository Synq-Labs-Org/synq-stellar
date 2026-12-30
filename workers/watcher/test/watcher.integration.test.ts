import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate, readWorkerPasses } from "../../../packages/ledger/src/index.ts";
import { BLEND_TESTNET_PIN, buildMissingDayRow, type DailyCloseRow, type MainnetRpc } from "@sync-stellar/market-reader";
import { connectAsWatcher } from "../src/db.ts";
import { assertNoSigningKeys, SigningKeyRefusedError } from "../src/env-guard.ts";
import { startWatcher } from "../src/loops.ts";
import { newMarketMemory, runMarketTick, type MarketMemory } from "../src/market.ts";
import { runPoolTick } from "../src/pool-tick.ts";
import { POOL_LOCK_KEY, prunePoolSnapshots, storeCoinDay, storeMoodDay, withTryAdvisoryLock } from "../src/store.ts";
import {
  advance, fakeMainnetRpc, fakeTestnetRpc, fakeWeb, unix, webControls,
  type Clock, type Feed, type WebControls,
} from "./fakes.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const TEST_DB_BASE = process.env.SYNC_TEST_DATABASE_URL!;
const DB_NAME = `sync_watcher_test_${randomBytes(6).toString("hex")}`;
const XLM = "stellar:native";

/** The test's own login, which may read and clear everything. */
let owner: pg.Pool;
/** The collector's: the same server, switched to sync_watcher. */
let pool: pg.Pool;
let admin: pg.Client;
let dbUrl: string;

beforeAll(async () => {
  const url = new URL(TEST_DB_BASE);
  admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  url.pathname = `/${DB_NAME}`;
  dbUrl = url.toString();
  owner = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(owner);
  await migrate(owner); // a second run changes nothing
  pool = await connectAsWatcher(dbUrl, () => {});
}, 60_000);

afterAll(async () => {
  await pool?.end(); // unset when connecting failed: the database is still dropped
  await owner.end();
  await vi.waitFor(async () => {
    expect((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [DB_NAME])).rowCount).toBe(0);
  }, 5_000).catch(() => {});
  await admin.query(`DROP DATABASE ${DB_NAME} WITH (FORCE)`);
  await admin.end();
});

beforeEach(async () => {
  await owner.query(`TRUNCATE coin_prices, coin_reads, mood_days, pool_snapshots, pool_daily, worker_passes,
    market_source_health, market_switches, coin_days`);
});

const clockAt = (iso: string): Clock => ({ now: unix(iso), ledger: 66_200_000 });
const rows = async <T extends pg.QueryResultRow>(sql: string, args: unknown[] = []) => (await owner.query<T>(sql, args)).rows;

interface World {
  clock: Clock;
  down: Set<string>;
  asked: Map<Feed, number>;
  web: WebControls;
  memory: MarketMemory;
  lines: string[];
  tick: () => Promise<Awaited<ReturnType<typeof runMarketTick>>>;
}

function world(iso = "2027-03-10T12:00:00Z"): World {
  const clock = clockAt(iso);
  const down = new Set<string>();
  const asked = new Map<Feed, number>();
  const web = webControls();
  const lines: string[] = [];
  const memory = newMarketMemory();
  const node = () => fakeMainnetRpc(clock, down, asked);
  const deps = {
    mainnetRpcs: [{ label: "a", server: node() }, { label: "b", server: node() }] as const,
    web: fakeWeb(clock, web),
    log: (line: string) => { lines.push(line); },
  };
  return { clock, down, asked, web, memory, lines, tick: () => runMarketTick(pool, deps, memory) };
}

async function lastGood(): Promise<Record<string, number>> {
  const found = await rows<{ source: string; at: string }>(
    "SELECT source, extract(epoch FROM last_good_at)::bigint::text AS at FROM market_source_health ORDER BY source");
  return Object.fromEntries(found.map((r) => [r.source, Number(r.at)]));
}

const switchOff = (scope: string) => owner.query(
  `INSERT INTO market_switches (scope, is_on, reason) VALUES ($1, false, 'test')
   ON CONFLICT (scope) DO UPDATE SET is_on = false, changed_at = now()`, [scope]);

describe("keys", () => {
  const fakeSecret = "S" + "A".repeat(55);

  it("refuses the names this repo gives its keys and any Stellar secret, without repeating the value", () => {
    for (const name of [
      "AGENT_SECRET_KEY", "EXECUTION_SOURCE_SECRET_KEY", "FEE_PAYER_SECRET", "RELAYER_SECRET_KEY", "SOROSWAP_SECRETS",
      "SIGNED_BYTES_KEYS", "EMAIL_KEYS", "EMAIL_LOOKUP_KEY", "RESEND_API_KEY", "RESEND_WEBHOOK_SECRET", "PRIVATE_KEY",
      "MNEMONIC", "SYNC_LIVE_FUNDER_KEY_FILE", "SMOKE_KEY_DIR", "SYNC_KEY_SOURCE", "SYNC_SECRETS_DIR",
    ]) {
      expect(() => assertNoSigningKeys({ [name]: "anything" }), name).toThrow(SigningKeyRefusedError);
    }
    for (const value of [fakeSecret, `key: ${fakeSecret}\n`]) {
      try {
        assertNoSigningKeys({ SOME_CUSTOM_VAR: value });
        expect.unreachable("should have thrown");
      } catch (e) {
        expect(e).toBeInstanceOf(SigningKeyRefusedError);
        expect((e as Error).message).toContain("SOME_CUSTOM_VAR");
        expect((e as Error).message).not.toContain(fakeSecret);
      }
    }
    expect(() => assertNoSigningKeys({
      PATH: "/usr/bin", HOME: "/home/x", DATABASE_URL: "postgres://x", STELLAR_RPC_URL: "https://x",
      SPONSOR_PUBLIC_KEY: "G" + "A".repeat(55), WATCHER_POOL_INTERVAL_MS: "60000",
    })).not.toThrow();
  });

  it("stops the process before it starts when it is given a key", async () => {
    const { code, said } = await new Promise<{ code: number | null; said: string }>((resolve) => {
      const child = spawn(process.execPath, ["workers/watcher/src/main.ts"], {
        cwd: ROOT, env: { PATH: process.env.PATH ?? "", DATABASE_URL: dbUrl, AGENT_SECRET_KEY: fakeSecret },
      });
      let said = "";
      child.stderr.on("data", (d: Buffer) => { said += d.toString(); });
      child.once("exit", (c) => resolve({ code: c, said }));
    });
    expect(code).toBe(1);
    expect(said).toContain("AGENT_SECRET_KEY");
    expect(said).not.toContain(fakeSecret);
  });
});

describe("the collector's database login, read from the catalogue", () => {
  it("works as sync_watcher, which cannot log in by itself and is in no other role", async () => {
    expect((await pool.query("SELECT current_user AS u")).rows[0]).toEqual({ u: "sync_watcher" });
    expect(await rows(`SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole,
      (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS member_of
      FROM pg_roles r WHERE rolname IN ('sync_watcher', 'sync_watcher_beat') ORDER BY rolname`)).toEqual(
      ["sync_watcher", "sync_watcher_beat"].map((rolname) => ({
        rolname, rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, member_of: 0,
      })));
  });

  const rights = async (role: string) => {
    const tables = await rows<{ t: string; rights: string }>(
      `SELECT n.nspname || '.' || c.relname AS t, string_agg(p.priv, ' ' ORDER BY p.priv) AS rights
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY['DELETE','INSERT','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']) AS p(priv)
       WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast'
         AND (has_table_privilege($1, c.oid, p.priv)
              OR (p.priv IN ('INSERT','REFERENCES','SELECT','UPDATE') AND has_any_column_privilege($1, c.oid, p.priv)))
       GROUP BY 1 ORDER BY 1`, [role]);
    const sequences = await rows<{ s: string }>(
      `SELECT n.nspname || '.' || c.relname AS s FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE CASE WHEN c.relkind = 'S' THEN has_sequence_privilege($1, c.oid, 'USAGE, SELECT, UPDATE') END ORDER BY 1`, [role]);
    // A function that runs with its owner's rights is a right of its own.
    const functions = await rows<{ f: string }>(
      `SELECT n.nspname || '.' || p.proname AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND p.prorettype <> 'trigger'::regtype AND n.nspname NOT IN ('pg_catalog','information_schema')
         AND has_function_privilege($1, p.oid, 'EXECUTE') ORDER BY 1`, [role]);
    const creates = await rows<{ n: string }>(
      "SELECT nspname AS n FROM pg_namespace WHERE has_schema_privilege($1, oid, 'CREATE')", [role]);
    return { tables: Object.fromEntries(tables.map((r) => [r.t, r.rights])), sequences: sequences.map((r) => r.s), functions: functions.map((r) => r.f), creates };
  };

  it("holds rights on the market tables only: none on chats, groups, people or money", async () => {
    expect(await rights("sync_watcher")).toEqual({
      tables: {
        "public.coin_days": "INSERT SELECT",
        "public.coin_prices": "INSERT SELECT",
        "public.coin_reads": "INSERT SELECT",
        "public.market_source_health": "INSERT SELECT UPDATE",
        "public.market_switches": "SELECT",
        "public.mood_days": "INSERT SELECT",
        "public.pool_daily": "INSERT SELECT UPDATE",
        "public.pool_snapshots": "DELETE INSERT SELECT",
      },
      sequences: ["public.coin_prices_id_seq", "public.coin_reads_id_seq", "public.pool_snapshots_id_seq"],
      functions: ["public.watcher_beat"],
      creates: [],
    });
    expect(await rights("sync_watcher_beat")).toEqual({
      tables: { "public.worker_passes": "INSERT SELECT UPDATE" }, sequences: [], functions: ["public.watcher_beat"], creates: [],
    });
  });

  it("cannot switch itself back on, rewrite a day, or write another worker's sign of life", async () => {
    for (const sql of [
      "INSERT INTO market_switches (scope, is_on) VALUES ('ALL', true)",
      "UPDATE market_switches SET is_on = true",
      "DELETE FROM coin_days",
      "DELETE FROM pool_daily",
      "INSERT INTO worker_passes (service, stale_after_secs) VALUES ('agent', 180)",
      "SELECT count(*) FROM users",
    ]) {
      await expect(pool.query(sql), sql).rejects.toThrow(/permission denied/);
    }
  });

  it("can only say the collector is alive for between three minutes and an hour", async () => {
    await pool.query("SELECT watcher_beat(2000000000)");
    expect((await rows("SELECT service, stale_after_secs FROM worker_passes"))).toEqual([{ service: "marketFacts", stale_after_secs: 3600 }]);
    await pool.query("SELECT watcher_beat(1)");
    expect((await rows("SELECT stale_after_secs FROM worker_passes"))).toEqual([{ stale_after_secs: 180 }]);
    expect((await readWorkerPasses(owner)).marketFacts.running).toBe(true);
  });
});

describe("one good tick", () => {
  it("stores each feed and the joined figure, every past day, mood, flags, supply, status and the toml check", async () => {
    const w = world();
    const result = await w.tick();
    expect(result.good).toEqual(["chainlink", "horizon", "mood", "redstone", "reflector", "status", "supply", "toml"]);

    expect(await rows(`SELECT coin_id, source, led_by, state FROM coin_prices WHERE coin_id = $1 ORDER BY source`, [XLM])).toEqual([
      { coin_id: XLM, source: "chainlink-mainnet", led_by: null, state: "OK" },
      { coin_id: XLM, source: "joined", led_by: "reflector", state: "OK" },
      { coin_id: XLM, source: "redstone-mainnet-sep40", led_by: null, state: "OK" },
      { coin_id: XLM, source: "reflector-mainnet-cex", led_by: null, state: "OK" },
    ]);
    expect((await rows("SELECT count(*)::int AS n FROM coin_prices WHERE source = 'joined' AND state = 'OK'"))[0]).toEqual({ n: 4 });
    expect((await rows(`SELECT min(day)::text AS first, max(day)::text AS last, count(*)::int AS n,
      count(*) FILTER (WHERE state = 'OK' AND day_price = 1178000 AND close = 1178000)::int AS ok, max(source_count) AS sources
      FROM coin_days`))[0]).toEqual({ first: "2027-03-01", last: "2027-03-09", n: 9, ok: 9, sources: 1 });
    expect((await rows("SELECT count(*)::int AS n, max(day)::text AS last FROM mood_days"))[0]).toEqual({ n: 40, last: "2027-03-10" });
    expect((await rows("SELECT kind, state FROM coin_reads ORDER BY kind")).map((r) => `${r.kind} ${r.state}`)).toEqual([
      "CIRCULATING_SUPPLY OK", "ISSUER_FLAGS OK", "NETWORK_STATUS OK", "STELLAR_TOML OK", "SUPPLY OK",
    ]);
    expect(await lastGood()).toEqual({
      chainlink: w.clock.now, horizon: w.clock.now, mood: w.clock.now, redstone: w.clock.now, reflector: w.clock.now,
    });
    expect((await readWorkerPasses(owner)).marketFacts.running).toBe(true);
  });

  it("asks nothing again five minutes later that it already holds, and writes no row twice", async () => {
    const w = world();
    await w.tick();
    const before = await rows("SELECT (SELECT count(*) FROM coin_days) AS d, (SELECT count(*) FROM coin_reads) AS r");
    w.web.asked.length = 0;
    advance(w.clock, 300);
    await w.tick();
    expect(w.web.asked).toEqual(["https://status.stellar.org/api/v2/summary.json"]);
    expect(await rows("SELECT (SELECT count(*) FROM coin_days) AS d, (SELECT count(*) FROM coin_reads) AS r")).toEqual(before);
  });
});

describe("one sign of life for each source", () => {
  it("a feed that fails for an hour keeps its old time while the others go on", async () => {
    const w = world();
    await w.tick();
    const started = w.clock.now;
    w.down.add("chainlink");
    for (let minute = 5; minute <= 60; minute += 5) {
      advance(w.clock, 300);
      await w.tick();
    }
    const after = await lastGood();
    expect(after).toMatchObject({ chainlink: started, reflector: started + 3600, redstone: started + 3600 });
    const stale = await rows<{ source: string }>(
      "SELECT source FROM market_source_health WHERE last_good_at + make_interval(secs => stale_after_secs) < to_timestamp($1) AND source IN ('reflector','redstone','chainlink')",
      [w.clock.now]);
    expect(stale).toEqual([{ source: "chainlink" }]);
  });

  it("writes none, and no heartbeat, when every read fails", async () => {
    const w = world();
    w.down.add("reflector").add("redstone").add("chainlink");
    for (const page of ["horizon", "supply", "status", "mood", "toml"] as const) w.web.down.add(page);
    const result = await w.tick();
    expect(result.good).toEqual([]);
    expect(await lastGood()).toEqual({});
    expect(await rows("SELECT service FROM worker_passes")).toEqual([]);
  });

  it("does not count a mood page that has stopped, nor keep its old figure as today's (4_COINS case 33)", async () => {
    const w = world();
    w.web.moodDaysBehind = 3;
    const result = await w.tick();
    expect(result.good).not.toContain("mood");
    expect((await lastGood()).mood).toBeUndefined();
    expect((await rows("SELECT max(day)::text AS last FROM mood_days"))[0]).toEqual({ last: "2027-03-07" });
  });

  it("a feed that answers for one coin only is not counted as working", async () => {
    const w = world();
    w.down.add("chainlink:USDC");
    const result = await w.tick();
    expect(result.good).not.toContain("chainlink");
    expect((await lastGood()).chainlink).toBeUndefined();
    expect((await lastGood()).reflector).toBe(w.clock.now);
    expect((await rows("SELECT count(*)::int AS n FROM coin_prices WHERE source = 'chainlink-mainnet'"))[0]).toEqual({ n: 1 });
  });
});

describe("operator switches", () => {
  it("ALL off reads nothing at all", async () => {
    const w = world();
    await switchOff("ALL");
    const result = await w.tick();
    expect(result.good).toEqual([]);
    expect([w.web.asked.length, w.asked.size]).toEqual([0, 0]);
    const poolResult = await runPoolTick(pool, fakeTestnetRpc(w.clock), () => {});
    expect(poolResult).toMatchObject({ stored: 0, good: false });
    expect(await rows("SELECT service FROM worker_passes")).toEqual([]);
  });

  it("one source off is not read, the rest go on, and switching it on again needs no new build", async () => {
    const w = world();
    for (const scope of ["chainlink", "horizon", "pool"]) await switchOff(scope);
    await w.tick();
    expect(w.asked.has("chainlink")).toBe(false);
    expect(w.web.asked.filter((u) => u.includes("horizon.stellar.org"))).toEqual([]);
    expect(Object.keys(await lastGood())).toEqual(["mood", "redstone", "reflector"]);
    expect((await runPoolTick(pool, fakeTestnetRpc(w.clock), () => {})).stored).toBe(0);

    await owner.query("UPDATE market_switches SET is_on = true");
    advance(w.clock, 300);
    await w.tick();
    expect(Object.keys(await lastGood())).toEqual(["chainlink", "horizon", "mood", "redstone", "reflector"]);
  });
});

describe("daily closes", () => {
  const latest = () => rows<{ day: string; revision: number; state: string; reason: string | null; source_count: number }>(
    `SELECT DISTINCT ON (day) day::text AS day, revision, state, reason, source_count FROM coin_days
     ORDER BY day DESC, revision DESC`);

  it("Horizon down for a day: four tries, then MISSING, filled later as a new revision (5_QUANT case 21)", async () => {
    const w = world("2027-03-09T12:00:00Z");
    await w.tick();
    w.web.down.add("horizon");
    // 00:30, 01:30, 02:30, 03:30: nothing is written off yet.
    advance(w.clock, unix("2027-03-10T00:30:00Z") - w.clock.now);
    for (let hour = 0; hour < 4; hour++) {
      await w.tick();
      expect((await latest()).map((r) => r.day)).not.toContain("2027-03-09");
      advance(w.clock, 3600);
    }
    await w.tick();
    expect((await latest())[0]).toEqual({ day: "2027-03-09", revision: 1, state: "MISSING", reason: "NO_ROW", source_count: 0 });
    w.web.down.delete("horizon");
    advance(w.clock, 3600);
    await w.tick();
    expect((await latest())[0]).toMatchObject({ day: "2027-03-09", revision: 2, state: "OK", reason: "LATE_ROW" });
  });

  it("a shorter history takes nothing away (5_QUANT case 22), and a long gap is filled from the whole record", async () => {
    const w = world();
    await w.tick();
    w.web.firstDay = "2027-03-08";
    advance(w.clock, 86_400);
    await w.tick();
    expect((await rows("SELECT min(day)::text AS first, max(day)::text AS last, count(*)::int AS n FROM coin_days"))[0])
      .toEqual({ first: "2027-03-01", last: "2027-03-10", n: 10 });
    // Three weeks asleep: more than the newest week is asked for.
    w.web.firstDay = "2027-03-01";
    advance(w.clock, 21 * 86_400);
    await w.tick();
    expect((await rows("SELECT count(*)::int AS n, count(*) FILTER (WHERE state = 'OK')::int AS ok, max(day)::text AS last FROM coin_days"))[0])
      .toEqual({ n: 31, ok: 31, last: "2027-03-31" });
  });

  it("checks a close against the last stored feed price of that day, and says two sources saw it", async () => {
    const w = world("2027-03-09T23:30:00Z");
    await w.tick();
    advance(w.clock, unix("2027-03-10T00:30:00Z") - w.clock.now);
    await w.tick();
    expect((await latest())[0]).toMatchObject({ day: "2027-03-09", state: "OK", source_count: 2 });
  });

  it("a day Horizon never had stays MISSING, never filled in (4_COINS case 29)", async () => {
    const client = await owner.connect();
    try {
      await storeCoinDay(client, { ...buildMissingDayRow(XLM, "2027-03-02"), state: "OK", reason: null, close: 1n, dayPrice: 1n, sourceCount: 1 });
    } finally {
      client.release();
    }
    const w = world();
    w.web.firstDay = "2027-03-06";
    await w.tick();
    expect((await latest()).filter((r) => r.state === "MISSING").map((r) => r.day))
      .toEqual(["2027-03-05", "2027-03-04", "2027-03-03"]);
  });

  it("keeps every old row: a correction is a new row, a zero close and an OK day with no day price are refused", async () => {
    const client = await pool.connect();
    try {
      const first: DailyCloseRow = {
        coinId: XLM, network: "MAIN", day: "2026-12-20", source: "horizon-dex", close: 1_198_319n, closeRN: 10n, closeRD: 83n,
        decimals: 7, dayPrice: 1_190_000n, volume: 1000n, counterVolume: 119n, trades: 5n, sourceCount: 1,
        state: "OK", reason: null, rawHash: "1".repeat(64),
      };
      expect(await storeCoinDay(client, first)).toBe(true);
      expect(await storeCoinDay(client, first)).toBe(false);
      expect(await storeCoinDay(client, { ...first, close: 1_200_000n, rawHash: "2".repeat(64) })).toBe(true);
      expect(await rows("SELECT revision, close, reason FROM coin_days ORDER BY revision")).toEqual([
        { revision: 1, close: "1198319", reason: null },
        { revision: 2, close: "1200000", reason: "HORIZON_REVISION" },
      ]);
      await expect(owner.query("UPDATE coin_days SET close = 999")).rejects.toThrow(/cannot be changed/);
      await expect(owner.query("DELETE FROM coin_days")).rejects.toThrow(/cannot be changed/);
      await expect(storeCoinDay(client, { ...first, day: "2026-12-21", close: 0n })).rejects.toThrow(/check constraint/);
      await expect(storeCoinDay(client, { ...first, day: "2026-12-21", dayPrice: null })).rejects.toThrow(/check constraint/);
      await expect(storeMoodDay(client, { day: "2026-12-24", value: 150, source: "alternative.me", rawHash: "b".repeat(64) }))
        .rejects.toThrow(/check constraint/);
    } finally {
      client.release();
    }
  });
});

describe("the test pool", () => {
  const series = () => rows<{ first_ledger: string; ledger: string }>(
    "SELECT first_ledger, ledger FROM pool_snapshots WHERE coin = $1 ORDER BY id", [BLEND_TESTNET_PIN.coins[0]]);

  it("stores each coin once a minute, however many copies read, and marks the pool alive", async () => {
    const clock = clockAt("2027-03-10T12:00:00Z");
    const node = fakeTestnetRpc(clock);
    const [a, b] = await Promise.all([runPoolTick(pool, node, () => {}), runPoolTick(pool, node, () => {})]);
    expect(a.stored + b.stored).toBe(2);
    advance(clock, 20);
    expect((await runPoolTick(pool, node, () => {})).stored).toBe(0);
    advance(clock, 60);
    expect((await runPoolTick(pool, node, () => {})).stored).toBe(2);
    expect(await lastGood()).toEqual({ pool: clock.now });
    expect((await rows("SELECT readings, minutes_nearly_full, rate_mid_7 > 0 AS rate FROM pool_daily"))[0])
      .toEqual({ readings: 2, minutes_nearly_full: 0, rate: true });
  });

  it("does not mark the pool alive while a figure is missing, and stores it as NULL", async () => {
    const clock = clockAt("2027-03-10T12:00:00Z");
    const result = await runPoolTick(pool, fakeTestnetRpc(clock, { balanceDown: true }), () => {});
    expect(result).toMatchObject({ stored: 2, good: false });
    expect(await lastGood()).toEqual({});
    expect((await rows("SELECT cash_atoms, free_atoms, backstop_q4w_pct, bad_debt_atoms FROM pool_snapshots LIMIT 1"))[0])
      .toEqual({ cash_atoms: null, free_atoms: null, backstop_q4w_pct: null, bad_debt_atoms: null });
  });

  it("a node a few ledgers behind joins the series; a reset of the network starts a new one (5_QUANT case 28)", async () => {
    const clock = clockAt("2027-03-10T12:00:00Z");
    const node = fakeTestnetRpc(clock);
    await runPoolTick(pool, node, () => {});
    clock.now += 60;
    clock.ledger -= 7;
    await runPoolTick(pool, node, () => {});
    expect((await series()).map((r) => r.first_ledger)).toEqual(["66200000", "66200000"]);
    clock.now += 60;
    clock.ledger = 12;
    await runPoolTick(pool, node, () => {});
    expect((await series()).at(-1)).toEqual({ first_ledger: "12", ledger: "12" });
  });

  it("new pool code starts its own rows with nothing in them, and is never joined (5_QUANT case 29)", async () => {
    const clock = clockAt("2027-03-10T12:00:00Z");
    await runPoolTick(pool, fakeTestnetRpc(clock), () => {});
    advance(clock, 60);
    const lines: string[] = [];
    const result = await runPoolTick(pool, fakeTestnetRpc(clock, { codeHash: "e".repeat(64) }), (l) => lines.push(l));
    expect(result.good).toBe(false);
    expect(await rows("SELECT count(*)::int AS n, count(b_rate)::int AS read FROM pool_snapshots WHERE code_hash = $1", ["e".repeat(64)]))
      .toEqual([{ n: 2, read: 0 }]);
    expect(lines.join(" ")).toContain("code is not the reviewed one");
  });

  it("drops raw readings after 14 days, but keeps the days and the newest reading of each series", async () => {
    const clock = clockAt("2026-01-05T12:00:00Z");
    await runPoolTick(pool, fakeTestnetRpc(clock), () => {});
    advance(clock, 60);
    await runPoolTick(pool, fakeTestnetRpc(clock), () => {});
    const client = await pool.connect();
    try {
      await prunePoolSnapshots(client, unix("2027-03-10T12:00:00Z"));
    } finally {
      client.release();
    }
    expect((await rows("SELECT count(*)::int AS n FROM pool_snapshots"))[0]).toEqual({ n: 2 });
    expect((await rows("SELECT count(*)::int AS n FROM pool_daily"))[0]).toEqual({ n: 2 });
  });
});

describe("two loops", () => {
  it("a hung market loop never delays the pool loop, and stop() ends both (4_COINS case 46)", async () => {
    let release!: () => void;
    const hung = new Promise<never>((_resolve, reject) => { release = () => reject(new Error("aborted")); });
    const stuck: MainnetRpc = {
      getNetwork: () => hung, getHealth: () => hung, getContractData: () => hung, simulateTransaction: () => hung,
    };
    const clock = clockAt("2027-03-10T12:00:00Z");
    let poolBeats = 0;
    let marketBeats = 0;
    const handle = startWatcher({
      pool,
      mainnetRpcs: [{ label: "a", server: stuck }, { label: "b", server: stuck }],
      web: fakeWeb(clock, webControls()),
      testnetRpc: fakeTestnetRpc(clock),
      poolIntervalMs: 20,
      marketIntervalMs: 20,
      onPoolBeat: () => { poolBeats++; advance(clock, 60); },
      onMarketBeat: () => { marketBeats++; },
    });
    await vi.waitFor(() => expect(poolBeats).toBeGreaterThanOrEqual(3), { timeout: 5_000 });
    expect(marketBeats).toBe(0);
    release();
    await handle.stop();
  });

  it("two copies never tick at once", async () => {
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [POOL_LOCK_KEY.toString()]);
      expect(await withTryAdvisoryLock(pool, POOL_LOCK_KEY, async () => "ran")).toEqual({ acquired: false });
      await holder.query("SELECT pg_advisory_unlock($1)", [POOL_LOCK_KEY.toString()]);
    } finally {
      holder.release();
    }
  });
});
