/**
 * Postgres persistence for market records (`0041_market_records.sql`).
 * Unknown values are stored as NULL, never 0. `coin_days` is strictly append-only.
 */
import type { Pool, PoolClient } from "pg";
import {
  scaleTo18,
  type DailyCloseRow, type FeedReading, type IssuerFlagsRead, type LumensSupplyRead,
  type MoodDayRow, type PoolSnapshotRow, type StellarNetworkStatus,
} from "@sync-stellar/market-reader";

const POOL_LOCK_KEY = 41_001_001n;
const MARKET_LOCK_KEY = 41_001_002n;

/** Runs `fn` only if this process acquires the Postgres session advisory lock. Never queues or blocks. */
export async function withTryAdvisoryLock<T>(
  pool: Pool,
  lockKey: bigint,
  fn: (client: PoolClient) => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const client = await pool.connect();
  let broken = false;
  try {
    const res = await client.query<{ got: boolean }>("SELECT pg_try_advisory_lock($1) AS got", [lockKey.toString()]);
    if (!res.rows[0]?.got) return { acquired: false };
    try {
      const value = await fn(client);
      return { acquired: true, value };
    } finally {
      // A connection that could not give the lock back must not go back to the pool still holding it.
      await client.query("SELECT pg_advisory_unlock($1)", [lockKey.toString()]).catch(() => { broken = true; });
    }
  } finally {
    client.release(broken);
  }
}

export { POOL_LOCK_KEY, MARKET_LOCK_KEY };

export async function recordWatcherBeat(client: PoolClient, staleAfterSecs: number): Promise<void> {
  await client.query("SELECT watcher_beat($1)", [Math.max(180, Math.ceil(staleAfterSecs))]);
}

export type Source = "reflector" | "redstone" | "chainlink" | "horizon" | "mood" | "pool";

/** By scope; no row means on. */
export async function readSwitches(client: PoolClient): Promise<(scope: string) => boolean> {
  const res = await client.query<{ scope: string; is_on: boolean }>("SELECT scope, is_on FROM market_switches");
  const off = new Set(res.rows.filter((r) => !r.is_on).map((r) => r.scope));
  return (scope) => !off.has("ALL") && !off.has(scope);
}

/** Call only after a good reading of this source, with the chain's own time of it. */
export async function markSourceGood(client: PoolClient, source: Source, atSecs: bigint, staleAfterSecs: number): Promise<void> {
  await client.query(
    `INSERT INTO market_source_health (source, last_good_at, stale_after_secs) VALUES ($1, to_timestamp($2), $3)
     ON CONFLICT (source) DO UPDATE SET
       last_good_at = greatest(market_source_health.last_good_at, EXCLUDED.last_good_at),
       stale_after_secs = EXCLUDED.stale_after_secs`,
    [source, atSecs.toString(), staleAfterSecs],
  );
}

export async function storeCoinPrice(
  client: PoolClient,
  coinId: string,
  source: string,
  rpcLabel: string,
  reading: FeedReading,
  ledBy: "reflector" | "redstone" | "chainlink" | null = null,
): Promise<boolean> {
  const sourceAt = new Date(Number(reading.feedTime) * 1000);
  const res = await client.query(
    `INSERT INTO coin_prices (coin_id, network, source, value, decimals, source_at, ledger, rpc, state, raw_hash, led_by)
     VALUES ($1, 'MAIN', $2, $3, $4, $5, $6, $7, 'OK', $8, $9)
     ON CONFLICT (coin_id, network, source, source_at) DO NOTHING`,
    [coinId, source, reading.atoms.toString(), reading.decimals, sourceAt, reading.ledger, rpcLabel, reading.rawHash, ledBy],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function storeCoinPriceIssue(
  client: PoolClient,
  coinId: string,
  source: string,
  rpcLabel: string,
  sourceAtSecs: bigint,
  decimals: number,
  state: "DISAGREE" | "INVALID",
): Promise<boolean> {
  const sourceAt = new Date(Number(sourceAtSecs) * 1000);
  const res = await client.query(
    `INSERT INTO coin_prices (coin_id, network, source, value, decimals, source_at, ledger, rpc, state, raw_hash)
     VALUES ($1, 'MAIN', $2, NULL, $3, $4, NULL, $5, $6, NULL)
     ON CONFLICT (coin_id, network, source, source_at) DO NOTHING`,
    [coinId, source, decimals, sourceAt, rpcLabel, state],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Append-only insert into `coin_days`. A day already held gets a new revision only when Horizon now says something
 * else, or when the same figures have since been checked against a second source. Nothing is updated or deleted.
 */
export async function storeCoinDay(client: PoolClient, row: DailyCloseRow): Promise<boolean> {
  const prev = await client.query<{ revision: number; raw_hash: string; source_count: number; state: string }>(
    `SELECT revision, raw_hash, source_count, state FROM coin_days
     WHERE coin_id = $1 AND network = 'MAIN' AND day = $2 AND source = $3
     ORDER BY revision DESC LIMIT 1`,
    [row.coinId, row.day, row.source],
  );
  const latest = prev.rows[0];
  const same = latest?.raw_hash === row.rawHash;
  if (latest && same && row.sourceCount <= latest.source_count) return false;
  const revision = latest ? latest.revision + 1 : 1;
  const why = !latest ? null : latest.state === "MISSING" ? "LATE_ROW" : same ? "FEED_CHECKED" : "HORIZON_REVISION";
  const res = await client.query(
    `INSERT INTO coin_days (
       coin_id, network, day, source, revision, close, close_r_n, close_r_d, decimals,
       day_price, volume, counter_volume, trades, state, reason, raw_hash, source_count
     ) VALUES ($1, 'MAIN', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     ON CONFLICT (coin_id, network, day, source, revision) DO NOTHING`,
    [
      row.coinId, row.day, row.source, revision,
      row.close?.toString() ?? null, row.closeRN?.toString() ?? null, row.closeRD?.toString() ?? null, row.decimals,
      row.dayPrice?.toString() ?? null, row.volume?.toString() ?? null, row.counterVolume?.toString() ?? null,
      row.trades?.toString() ?? null, row.state, row.reason ?? why, row.rawHash, row.sourceCount,
    ],
  );
  return (res.rowCount ?? 0) > 0;
}

/** The newest day with a real row, and the first and all days that have any row. */
export async function readCoinDaySpan(client: PoolClient, coinId: string): Promise<{
  readonly newest: string | null; readonly days: ReadonlySet<string>;
}> {
  const res = await client.query<{ day: string; real: boolean }>(
    `SELECT day::text AS day, bool_or(state <> 'MISSING') AS real FROM coin_days
     WHERE coin_id = $1 AND network = 'MAIN' AND source = 'horizon-dex' GROUP BY day ORDER BY day`,
    [coinId],
  );
  return {
    newest: res.rows.filter((r) => r.real).at(-1)?.day ?? null,
    days: new Set(res.rows.map((r) => r.day)),
  };
}

/** By UTC day, the last joined feed price stored in that day's final hour, at 18 decimals: the check on a daily close. */
export async function readLastFeedByDay(client: PoolClient, coinId: string): Promise<Map<string, bigint>> {
  const res = await client.query<{ day: string; value: string; decimals: number }>(
    `SELECT DISTINCT ON ((source_at AT TIME ZONE 'UTC')::date)
       ((source_at AT TIME ZONE 'UTC')::date)::text AS day, value::text AS value, decimals
     FROM coin_prices
     WHERE coin_id = $1 AND network = 'MAIN' AND source = 'joined' AND state = 'OK'
       AND extract(hour FROM source_at AT TIME ZONE 'UTC') = 23
     ORDER BY (source_at AT TIME ZONE 'UTC')::date, source_at DESC`,
    [coinId],
  );
  return new Map(res.rows.flatMap((r) => {
    const scaled = scaleTo18(BigInt(r.value), r.decimals);
    return scaled === null ? [] : [[r.day, scaled] as const];
  }));
}

export async function storeMoodDay(client: PoolClient, row: MoodDayRow): Promise<boolean> {
  const res = await client.query(
    `INSERT INTO mood_days (day, value, source, raw_hash)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (day) DO NOTHING`,
    [row.day, row.value, row.source, row.rawHash],
  );
  return (res.rowCount ?? 0) > 0;
}

type ReadKind = "ISSUER_FLAGS" | "SUPPLY" | "CIRCULATING_SUPPLY" | "STELLAR_TOML" | "NETWORK_STATUS";

interface CoinRead {
  readonly coinId: string;
  readonly kind: ReadKind;
  readonly source: string;
  readonly state: "OK" | "UNVERIFIED" | "MISMATCH" | "MISSING";
  readonly rawHash: string;
  /** The chain's time when it was read. */
  readonly readAtSecs: bigint;
  readonly detail?: Record<string, unknown>;
  readonly value?: bigint;
  readonly sourceAt?: Date;
}

async function storeCoinRead(client: PoolClient, read: CoinRead): Promise<void> {
  await client.query(
    `INSERT INTO coin_reads (coin_id, network, kind, source, value, decimals, detail, source_at, read_at, state, raw_hash)
     VALUES ($1, 'MAIN', $2, $3, $4, $5, $6::jsonb, $7, to_timestamp($8), $9, $10)`,
    [
      read.coinId, read.kind, read.source, read.value?.toString() ?? null, read.value === undefined ? null : 7,
      read.detail ? JSON.stringify(read.detail) : null, read.sourceAt ?? null, read.readAtSecs.toString(), read.state, read.rawHash,
    ],
  );
}

/** Whether a reading of this kind was stored at or after `sinceSecs` of chain time. */
export async function hasCoinRead(client: PoolClient, coinId: string, kind: ReadKind, sinceSecs: bigint): Promise<boolean> {
  const res = await client.query(
    "SELECT 1 FROM coin_reads WHERE coin_id = $1 AND network = 'MAIN' AND kind = $2 AND read_at >= to_timestamp($3) LIMIT 1",
    [coinId, kind, sinceSecs.toString()],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function storeIssuerFlags(
  client: PoolClient, coinId: string, read: IssuerFlagsRead, expectedDomain: string | null, readAtSecs: bigint,
): Promise<void> {
  const domainMatches = expectedDomain === null ? null : read.homeDomain === expectedDomain;
  await storeCoinRead(client, {
    coinId, kind: "ISSUER_FLAGS", source: "horizon", rawHash: read.rawHash, readAtSecs,
    state: domainMatches === false ? "UNVERIFIED" : "OK",
    detail: {
      authRequired: read.authRequired, authRevocable: read.authRevocable, authImmutable: read.authImmutable,
      authClawbackEnabled: read.authClawbackEnabled, canMintMore: read.canMintMore, domainMatches,
    },
  });
}

export async function storeTomlCheck(
  client: PoolClient, coinId: string, matched: boolean, rawHash: string, readAtSecs: bigint,
): Promise<void> {
  await storeCoinRead(client, {
    coinId, kind: "STELLAR_TOML", source: "issuer-toml", detail: { matched }, state: matched ? "OK" : "MISMATCH",
    rawHash, readAtSecs,
  });
}

export async function storeLumensSupply(client: PoolClient, supply: LumensSupplyRead, readAtSecs: bigint): Promise<void> {
  const shared = {
    coinId: "stellar:native", source: "stellar-dashboard", state: "OK" as const,
    sourceAt: new Date(supply.updatedAt), rawHash: supply.rawHash, readAtSecs,
  };
  await storeCoinRead(client, { ...shared, kind: "SUPPLY", value: supply.totalSupplyAtoms });
  await storeCoinRead(client, { ...shared, kind: "CIRCULATING_SUPPLY", value: supply.circulatingSupplyAtoms });
}

/** A row when the word changes, and one an hour while it holds. */
export async function storeNetworkStatus(
  client: PoolClient, state: StellarNetworkStatus, rawHash: string, readAtSecs: bigint,
): Promise<void> {
  const last = await client.query<{ status: string; age: string }>(
    `SELECT detail->>'status' AS status, ($1::bigint - extract(epoch FROM read_at)::bigint)::text AS age FROM coin_reads
     WHERE coin_id = 'stellar:native' AND kind = 'NETWORK_STATUS' ORDER BY read_at DESC, id DESC LIMIT 1`,
    [readAtSecs.toString()],
  );
  if (last.rows[0]?.status === state && Number(last.rows[0].age) < 3600) return;
  await storeCoinRead(client, {
    coinId: "stellar:native", kind: "NETWORK_STATUS", source: "status.stellar.org", detail: { status: state },
    state: state === "UNKNOWN" ? "MISSING" : "OK", rawHash, readAtSecs,
  });
}

/** Where each series of this pool stands, by `codeHash:coin`. */
export async function readLatestPoolSeries(
  client: PoolClient, pool: string,
): Promise<Map<string, { readonly firstLedger: bigint; readonly lastLedger: bigint }>> {
  const res = await client.query<{ code_hash: string; coin: string; first_ledger: string; ledger: string }>(
    `SELECT DISTINCT ON (code_hash, coin) code_hash, coin, first_ledger, ledger FROM pool_snapshots
     WHERE network = 'TEST' AND pool = $1 ORDER BY code_hash, coin, id DESC`,
    [pool],
  );
  return new Map(res.rows.map((r) => [
    `${r.code_hash}:${r.coin}`, { firstLedger: BigInt(r.first_ledger), lastLedger: BigInt(r.ledger) },
  ]));
}

export async function storePoolSnapshotAndRollup(client: PoolClient, row: PoolSnapshotRow): Promise<boolean> {
  const inserted = await client.query(
    `INSERT INTO pool_snapshots (
       network, pool, code_hash, coin, first_ledger, ledger, observed_at,
       status, enabled, b_rate, d_rate, b_supply, d_supply, ir_mod,
       util_bps, apr_7, free_atoms, cash_atoms,
       backstop_tokens, backstop_blnd, backstop_usdc, backstop_q4w_pct, backstop_ok,
       bad_debt_atoms, raw_hash
     ) VALUES (
       'TEST', $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11, $12, $13,
       $14, $15, $16, $17,
       $18, $19, $20, $21, $22,
       $23, $24
     ) ON CONFLICT DO NOTHING`,
    [
      row.pool, row.codeHash, row.coin, row.firstLedger.toString(), row.ledger.toString(), row.observedAt,
      row.status, row.enabled,
      row.bRate?.toString() ?? null, row.dRate?.toString() ?? null,
      row.bSupply?.toString() ?? null, row.dSupply?.toString() ?? null,
      row.irMod?.toString() ?? null,
      row.utilBps, row.apr7?.toString() ?? null,
      row.freeAtoms?.toString() ?? null, row.cashAtoms?.toString() ?? null,
      row.backstopTokens?.toString() ?? null, row.backstopBlnd?.toString() ?? null,
      row.backstopUsdc?.toString() ?? null, row.backstopQ4wPct?.toString() ?? null,
      row.backstopOk,
      row.badDebtAtoms?.toString() ?? null,
      row.rawHash,
    ],
  );
  if ((inserted.rowCount ?? 0) === 0) return false;

  const day = row.observedAt.toISOString().slice(0, 10);
  await client.query(
    `INSERT INTO pool_daily (
       network, pool, code_hash, coin, first_ledger, day,
       index_12, d_rate_12, b_supply, d_supply,
       rate_low_7, rate_mid_7, rate_high_7,
       fill_mid_bps, fill_high_bps, minutes_nearly_full, readings
     )
     SELECT
       'TEST', $1, $2, $3, $4, $5::date,
       (SELECT s.b_rate FROM pool_snapshots s
        WHERE s.network = 'TEST' AND s.pool = $1 AND s.code_hash = $2 AND s.coin = $3 AND s.first_ledger = $4
          AND (s.observed_at AT TIME ZONE 'UTC')::date = $5::date AND s.b_rate IS NOT NULL
        ORDER BY s.ledger DESC LIMIT 1),
       (SELECT s.d_rate FROM pool_snapshots s
        WHERE s.network = 'TEST' AND s.pool = $1 AND s.code_hash = $2 AND s.coin = $3 AND s.first_ledger = $4
          AND (s.observed_at AT TIME ZONE 'UTC')::date = $5::date AND s.d_rate IS NOT NULL
        ORDER BY s.ledger DESC LIMIT 1),
       (SELECT s.b_supply FROM pool_snapshots s
        WHERE s.network = 'TEST' AND s.pool = $1 AND s.code_hash = $2 AND s.coin = $3 AND s.first_ledger = $4
          AND (s.observed_at AT TIME ZONE 'UTC')::date = $5::date AND s.b_supply IS NOT NULL
        ORDER BY s.ledger DESC LIMIT 1),
       (SELECT s.d_supply FROM pool_snapshots s
        WHERE s.network = 'TEST' AND s.pool = $1 AND s.code_hash = $2 AND s.coin = $3 AND s.first_ledger = $4
          AND (s.observed_at AT TIME ZONE 'UTC')::date = $5::date AND s.d_supply IS NOT NULL
        ORDER BY s.ledger DESC LIMIT 1),
       min(apr_7),
       percentile_disc(0.5) WITHIN GROUP (ORDER BY apr_7),
       max(apr_7),
       percentile_disc(0.5) WITHIN GROUP (ORDER BY util_bps),
       max(util_bps),
       count(*) FILTER (WHERE util_bps >= 9500)::int,
       count(*)::int
     FROM pool_snapshots
     WHERE network = 'TEST' AND pool = $1 AND code_hash = $2 AND coin = $3 AND first_ledger = $4
       AND (observed_at AT TIME ZONE 'UTC')::date = $5::date
     ON CONFLICT (network, pool, code_hash, coin, first_ledger, day) DO UPDATE SET
       index_12 = EXCLUDED.index_12,
       d_rate_12 = EXCLUDED.d_rate_12,
       b_supply = EXCLUDED.b_supply,
       d_supply = EXCLUDED.d_supply,
       rate_low_7 = EXCLUDED.rate_low_7,
       rate_mid_7 = EXCLUDED.rate_mid_7,
       rate_high_7 = EXCLUDED.rate_high_7,
       fill_mid_bps = EXCLUDED.fill_mid_bps,
       fill_high_bps = EXCLUDED.fill_high_bps,
       minutes_nearly_full = EXCLUDED.minutes_nearly_full,
       readings = EXCLUDED.readings`,
    [row.pool, row.codeHash, row.coin, row.firstLedger.toString(), day],
  );
  return true;
}

/**
 * Deletes raw readings older than 14 days of chain time. Keeps the newest of each series, so that a collector back
 * from a long stop can still tell that it is the same series. Never touches `pool_daily`.
 */
export async function prunePoolSnapshots(client: PoolClient, nowSecs: number, keepDays = 14): Promise<number> {
  const res = await client.query(
    `DELETE FROM pool_snapshots WHERE observed_at < to_timestamp($1) - make_interval(days => $2)
       AND id NOT IN (SELECT max(id) FROM pool_snapshots GROUP BY network, pool, code_hash, coin, first_ledger)`,
    [nowSecs, keepDays],
  );
  return res.rowCount ?? 0;
}
