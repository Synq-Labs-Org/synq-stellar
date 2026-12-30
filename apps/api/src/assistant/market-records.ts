/**
 * What the collector has written about the real market (`0041_market_records.sql`), read and nothing else. The API's own
 * login reads it; `sync_ai` has no right on these tables, and nobody's name, group or question stands beside a reading.
 * Nothing here asks anybody outside: a question that waits is answered from these rows or said to be not known.
 */
import type { Pool } from "pg";

export type FeedName = "reflector" | "redstone" | "chainlink";

export interface PriceRow {
  /** Null when the feeds did not agree, or the reading could not be used. */
  readonly value: bigint | null;
  readonly decimals: number;
  /** The feed's own time of the figure. */
  readonly at: Date;
  readonly state: "OK" | "DISAGREE" | "INVALID";
  /** Whose own figure it is. Never an average. */
  readonly ledBy: FeedName | null;
}

export interface DayRecord {
  /** UTC, `YYYY-MM-DD`. */
  readonly day: string;
  readonly state: "OK" | "DISPUTED" | "MISSING";
  /** The day's volume-weighted price. */
  readonly price: bigint | null;
  readonly decimals: number;
  readonly sources: number;
  /** The exchange gave another figure for this day after it was first read. */
  readonly corrected: boolean;
}

export interface CoinReading {
  readonly state: string;
  readonly detail: Readonly<Record<string, unknown>> | null;
  readonly value: bigint | null;
  /** The chain's time when it was read. */
  readonly at: Date;
}

export interface Health { readonly at: Date; readonly staleAfterSecs: number }

export interface MarketRecords {
  /** The newest joined reading, whatever its state, and the newest one the feeds agreed on. */
  price(coinId: string): Promise<{ readonly newest: PriceRow | null; readonly agreed: PriceRow | null }>;
  /** By source, when it last gave a good reading. */
  health(): Promise<ReadonlyMap<string, Health>>;
  /** Every day held, oldest first, each as its newest revision says it. */
  days(coinId: string): Promise<readonly DayRecord[]>;
  reading(coinId: string, kind: "ISSUER_FLAGS" | "STELLAR_TOML" | "SUPPLY"): Promise<CoinReading | null>;
  mood(): Promise<{ readonly day: string; readonly value: number } | null>;
  /** The newest time any record carries, so that a server clock running behind makes nothing look fresh. */
  newest(): Promise<Date | null>;
}

interface PriceSql { value: string | null; decimals: number; source_at: Date; state: PriceRow["state"]; led_by: FeedName | null }
const priceRow = (r: PriceSql | undefined): PriceRow | null =>
  r ? { value: r.value === null ? null : BigInt(r.value), decimals: r.decimals, at: r.source_at, state: r.state, ledBy: r.led_by } : null;

export function marketRecords(pool: Pool): MarketRecords {
  const joined = (coinId: string, agreed: boolean) => pool.query<PriceSql>(
    `SELECT value::text AS value, decimals, source_at, state, led_by FROM coin_prices
     WHERE coin_id = $1 AND network = 'MAIN' AND source = 'joined'${agreed ? " AND state = 'OK'" : ""}
     ORDER BY source_at DESC, id DESC LIMIT 1`, [coinId]);
  return {
    async price(coinId) {
      const [newest, agreed] = await Promise.all([joined(coinId, false), joined(coinId, true)]);
      return { newest: priceRow(newest.rows[0]), agreed: priceRow(agreed.rows[0]) };
    },
    async health() {
      const res = await pool.query<{ source: string; last_good_at: Date; stale_after_secs: number }>(
        "SELECT source, last_good_at, stale_after_secs FROM market_source_health");
      return new Map(res.rows.map((r) => [r.source, { at: r.last_good_at, staleAfterSecs: r.stale_after_secs }]));
    },
    async days(coinId) {
      const res = await pool.query<{ day: string; state: DayRecord["state"]; price: string | null; decimals: number; sources: number; corrected: boolean }>(
        `SELECT DISTINCT ON (day) day::text AS day, state, day_price::text AS price, decimals, source_count AS sources,
           coalesce(bool_or(reason = 'HORIZON_REVISION') OVER (PARTITION BY day), false) AS corrected
         FROM coin_days WHERE coin_id = $1 AND network = 'MAIN' AND source = 'horizon-dex'
         ORDER BY day, revision DESC`, [coinId]);
      return res.rows.map((r) => ({ ...r, price: r.price === null ? null : BigInt(r.price) }));
    },
    async reading(coinId, kind) {
      const res = await pool.query<{ state: string; detail: Record<string, unknown> | null; value: string | null; read_at: Date }>(
        `SELECT state, detail, value::text AS value, read_at FROM coin_reads
         WHERE coin_id = $1 AND network = 'MAIN' AND kind = $2 ORDER BY read_at DESC, id DESC LIMIT 1`, [coinId, kind]);
      const r = res.rows[0];
      return r ? { state: r.state, detail: r.detail, value: r.value === null ? null : BigInt(r.value), at: r.read_at } : null;
    },
    async mood() {
      const res = await pool.query<{ day: string; value: number }>("SELECT day::text AS day, value FROM mood_days ORDER BY day DESC LIMIT 1");
      return res.rows[0] ?? null;
    },
    async newest() {
      const res = await pool.query<{ at: Date | null }>(
        `SELECT greatest((SELECT max(last_good_at) FROM market_source_health),
                         (SELECT max(source_at) FROM coin_prices WHERE source = 'joined' AND state = 'OK')) AS at`);
      return res.rows[0]?.at ?? null;
    },
  };
}
