/**
 * Horizon readers for mainnet daily closes, issuer flags, asset records, XLM supply, and Stellar status.
 * Daily highs and lows from Stellar's DEX are unreliable and are NEVER parsed, returned, or stored here.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { safeFetchJson, type SafeFetchOptions } from "./hosts.ts";
import { scaleTo18, withinBps } from "./join.ts";
import { MAINNET_ASSETS } from "./pins.ts";

const DECIMAL_7 = 7;
const SCALE_7 = 10_000_000n;
const DISPUTED_DAY_PRICE_BPS = 1000n; // 10% from volume-weighted day price
const DISPUTED_FEED_BPS = 300n; // 3% from last stored oracle reading
const PAGE_LIMIT = 200;
/** A page of 200 days took 6.7 s on 26 December 2026, and is under 150 KB. */
export const HORIZON_DAYS_TIMEOUT_MS = 20_000;

const sha256Hex = (data: string): string => createHash("sha256").update(data).digest("hex");

/** Exact decimal string to bigint atoms (cuts extra fractional digits towards zero; no floats). */
export function decimalToAtoms(raw: string, decimals: number = DECIMAL_7): bigint | null {
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;
  const [whole, frac = ""] = raw.split(".");
  const padded = (frac + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole! + padded);
}

/** Strict schema for Horizon trade_aggregations: reads ONLY time, trade_count, volumes, avg, and close_r. */
const TradeAggRecordSchema = z.object({
  // Milliseconds of a four-digit year: days are compared as text. The other bounds keep every figure within its column.
  timestamp: z.string().regex(/^\d{1,14}$/),
  trade_count: z.string().regex(/^\d{1,18}$/),
  base_volume: z.string().regex(/^\d{1,25}(\.\d{1,20})?$/),
  counter_volume: z.string().regex(/^\d{1,25}(\.\d{1,20})?$/),
  avg: z.string().regex(/^\d{1,25}(\.\d{1,20})?$/),
  close_r: z.object({
    n: z.string().regex(/^\d{1,30}$/),
    d: z.string().regex(/^\d{1,30}$/),
  }),
});

const TradeAggPageSchema = z.object({
  _embedded: z.object({
    records: z.array(z.unknown()),
  }),
});

export interface DailyCloseRow {
  readonly coinId: string;
  readonly network: "MAIN";
  readonly day: string; // YYYY-MM-DD UTC
  readonly source: "horizon-dex";
  readonly close: bigint | null; // 7 decimals
  readonly closeRN: bigint | null;
  readonly closeRD: bigint | null;
  readonly decimals: 7;
  readonly dayPrice: bigint | null; // volume-weighted avg, 7 decimals
  readonly volume: bigint | null; // base volume, 7 decimals
  readonly counterVolume: bigint | null; // counter volume, 7 decimals
  readonly trades: bigint | null;
  readonly sourceCount: number; // 1 from Horizon alone, 2 when a feed reading was there to check the close
  readonly state: "OK" | "DISPUTED" | "MISSING";
  readonly reason: string | null;
  readonly rawHash: string;
}

export function utcDayFromUnixSeconds(unixSecs: bigint): string {
  return new Date(Number(unixSecs) * 1000).toISOString().slice(0, 10);
}

/**
 * Parses one Horizon daily trade_aggregation record into a DailyCloseRow.
 * Strictly ignores unfinished/future days (day >= todayUtcFromLedger).
 * Marks DISPUTED when close deviates >10% from volume-weighted dayPrice or >3% from lastFeedPrice18.
 */
export function parseDailyCloseRecord(
  coinId: string,
  rawRecord: unknown,
  ledgerTimeSecs: bigint,
  lastFeedPrice18: bigint | null = null,
): DailyCloseRow | null {
  const parsed = TradeAggRecordSchema.safeParse(rawRecord);
  if (!parsed.success) return null;
  const r = parsed.data;
  const tsMs = BigInt(r.timestamp);
  const tsSecs = tsMs / 1000n;
  const day = utcDayFromUnixSeconds(tsSecs);
  const todayUtc = utcDayFromUnixSeconds(ledgerTimeSecs);
  // Never store today's unfinished candle or any future day.
  if (day >= todayUtc) return null;

  const n = BigInt(r.close_r.n);
  const d = BigInt(r.close_r.d);
  const trades = BigInt(r.trade_count);
  const volume = decimalToAtoms(r.base_volume, DECIMAL_7);
  const counterVolume = decimalToAtoms(r.counter_volume, DECIMAL_7);
  const dayPrice = decimalToAtoms(r.avg, DECIMAL_7);
  const rawHash = sha256Hex(JSON.stringify({
    timestamp: r.timestamp,
    trade_count: r.trade_count,
    base_volume: r.base_volume,
    counter_volume: r.counter_volume,
    avg: r.avg,
    close_r: r.close_r,
  }));

  const missing = (why: string): DailyCloseRow => ({
    coinId, network: "MAIN", day, source: "horizon-dex",
    close: null, closeRN: null, closeRD: null, decimals: 7,
    dayPrice: null, volume, counterVolume, trades, sourceCount: 0,
    state: "MISSING", reason: why, rawHash,
  });
  if (n <= 0n || d <= 0n || trades === 0n) return missing("NO_VALID_CLOSE");
  const close = (n * SCALE_7) / d;
  if (close <= 0n) return missing("ZERO_CLOSE");
  // Look-backs use the volume-weighted price of the day; without one the day is not usable.
  if (dayPrice === null || dayPrice <= 0n) return missing("NO_DAY_PRICE");

  let state: "OK" | "DISPUTED" = "OK";
  let reason: string | null = null;
  const checkedByFeed = lastFeedPrice18 !== null && lastFeedPrice18 > 0n;
  if (!withinBps(close, dayPrice, DISPUTED_DAY_PRICE_BPS)) {
    state = "DISPUTED";
    reason = "CLOSE_FAR_FROM_DAY_PRICE";
  } else if (checkedByFeed && !withinBps(scaleTo18(close, DECIMAL_7)!, lastFeedPrice18, DISPUTED_FEED_BPS)) {
    state = "DISPUTED";
    reason = "CLOSE_FAR_FROM_FEED";
  }

  return {
    coinId, network: "MAIN", day, source: "horizon-dex",
    close, closeRN: n, closeRD: d, decimals: 7,
    dayPrice, volume, counterVolume, trades, sourceCount: checkedByFeed ? 2 : 1,
    state, reason, rawHash,
  };
}

export function buildMissingDayRow(coinId: string, day: string, reason = "NO_ROW"): DailyCloseRow {
  return {
    coinId, network: "MAIN", day, source: "horizon-dex",
    close: null, closeRN: null, closeRD: null, decimals: 7,
    dayPrice: null, volume: null, counterVolume: null, trades: null, sourceCount: 0,
    state: "MISSING", reason,
    rawHash: sha256Hex(`${coinId}:${day}:MISSING:${reason}`),
  };
}

export interface DailyClosesOptions extends SafeFetchOptions {
  readonly ledgerTimeSecs: bigint;
  /** By UTC day: the last stored feed price of that day, at 18 decimals. */
  readonly lastFeedByDay?: ReadonlyMap<string, bigint>;
}

interface DailyPage {
  readonly rows: readonly DailyCloseRow[];
  /** Start of the oldest day on the page, today's unfinished one included. Null for an empty page. */
  readonly oldestMs: number | null;
}

async function fetchDailyPage(options: DailyClosesOptions, limit: number, endTimeMs?: number): Promise<DailyPage> {
  const params = new URLSearchParams({
    base_asset_type: "native",
    counter_asset_type: "credit_alphanum4",
    counter_asset_code: MAINNET_ASSETS.USDC.code,
    counter_asset_issuer: MAINNET_ASSETS.USDC.issuer!,
    resolution: "86400000",
    order: "desc",
    limit: String(limit),
  });
  if (endTimeMs !== undefined) params.set("end_time", String(endTimeMs));
  const url = `https://horizon.stellar.org/trade_aggregations?${params.toString()}`;
  const page = TradeAggPageSchema.parse(await safeFetchJson(url, { timeoutMs: HORIZON_DAYS_TIMEOUT_MS, ...options }));
  const rows: DailyCloseRow[] = [];
  let oldestMs: number | null = null;
  // One bad record costs its own day, which is then stated as missing, and not the days beside it.
  const records = page._embedded.records.flatMap((raw) => TradeAggRecordSchema.safeParse(raw).data ?? []);
  if (records.length === 0 && page._embedded.records.length > 0) throw new Error("NO_READABLE_DAY");
  for (const rec of records) {
    const ms = Number(rec.timestamp);
    if (oldestMs === null || ms < oldestMs) oldestMs = ms;
    const day = utcDayFromUnixSeconds(BigInt(rec.timestamp) / 1000n);
    const feed18 = options.lastFeedByDay?.get(day) ?? null;
    const row = parseDailyCloseRecord(MAINNET_ASSETS.XLM.coinId, rec, options.ledgerTimeSecs, feed18);
    if (row) rows.push(row);
  }
  return { rows, oldestMs };
}

/** The newest days only: yesterday and the days before it. */
export async function fetchHorizonDailyCloses(
  options: DailyClosesOptions & { readonly limit: number },
): Promise<readonly DailyCloseRow[]> {
  return (await fetchDailyPage(options, Math.min(Math.max(options.limit, 1), PAGE_LIMIT))).rows;
}

/**
 * Every finished day of XLM against USDC that Horizon still has, oldest first. Pages back until one comes empty;
 * `end_time` is not included in the answer, so the next page ends exactly where the last one began.
 */
export async function fetchAllHorizonXlmCloses(options: DailyClosesOptions): Promise<readonly DailyCloseRow[]> {
  const byDay = new Map<string, DailyCloseRow>();
  let endTimeMs: number | undefined;
  // 20 pages are eleven years: a bound against a server that never comes to an end.
  for (let p = 0; p < 20; p++) {
    const page = await fetchDailyPage(options, PAGE_LIMIT, endTimeMs);
    if (page.oldestMs === null || (endTimeMs !== undefined && page.oldestMs >= endTimeMs)) break;
    for (const row of page.rows) byDay.set(row.day, row);
    endTimeMs = page.oldestMs;
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

const LedgersSchema = z.object({
  _embedded: z.object({ records: z.array(z.object({ closed_at: z.iso.datetime() })).min(1) }),
});

/** When Horizon's newest ledger closed, in unix seconds. */
export async function fetchHorizonLedgerTime(options: SafeFetchOptions = {}): Promise<bigint> {
  const raw = await safeFetchJson("https://horizon.stellar.org/ledgers?order=desc&limit=1", options);
  return BigInt(Math.floor(Date.parse(LedgersSchema.parse(raw)._embedded.records[0]!.closed_at) / 1000));
}

const IssuerAccountSchema = z.object({
  id: z.string().regex(/^G[A-Z2-7]{55}$/),
  home_domain: z.string().max(128).optional(),
  flags: z.object({
    auth_required: z.boolean(),
    auth_revocable: z.boolean(),
    auth_immutable: z.boolean(),
    auth_clawback_enabled: z.boolean(),
  }),
  signers: z.array(z.object({ weight: z.number().int().min(0) })),
});

export interface IssuerFlagsRead {
  readonly issuer: string;
  readonly homeDomain: string | null;
  readonly authRequired: boolean;
  readonly authRevocable: boolean;
  readonly authImmutable: boolean;
  readonly authClawbackEnabled: boolean;
  readonly canMintMore: boolean;
  readonly rawHash: string;
}

export function parseIssuerAccount(raw: unknown): IssuerFlagsRead {
  const a = IssuerAccountSchema.parse(raw);
  const canMintMore = a.signers.some((s) => s.weight > 0);
  const normalized = {
    issuer: a.id,
    homeDomain: a.home_domain ?? null,
    authRequired: a.flags.auth_required,
    authRevocable: a.flags.auth_revocable,
    authImmutable: a.flags.auth_immutable,
    authClawbackEnabled: a.flags.auth_clawback_enabled,
    canMintMore,
  };
  return { ...normalized, rawHash: sha256Hex(JSON.stringify(normalized)) };
}

export async function fetchIssuerFlags(issuer: string, options: SafeFetchOptions = {}): Promise<IssuerFlagsRead> {
  if (!/^G[A-Z2-7]{55}$/.test(issuer)) throw new Error("Invalid issuer address");
  const read = parseIssuerAccount(await safeFetchJson(`https://horizon.stellar.org/accounts/${issuer}`, options));
  if (read.issuer !== issuer) throw new Error("OTHER_ACCOUNT");
  return read;
}

const LumensSchema = z.object({
  updatedAt: z.iso.datetime(),
  originalSupply: z.string().regex(/^\d+(\.\d+)?$/),
  inflationLumens: z.string().regex(/^\d+(\.\d+)?$/),
  totalSupply: z.string().regex(/^\d+(\.\d+)?$/),
  circulatingSupply: z.string().regex(/^\d+(\.\d+)?$/),
  burnedLumens: z.string().regex(/^\d+(\.\d+)?$/),
});

export interface LumensSupplyRead {
  /** Total existing XLM in 7-decimal atoms (total less burned, ~50 billion, NEVER ledger total_coins 105 billion). */
  readonly totalSupplyAtoms: bigint;
  readonly circulatingSupplyAtoms: bigint;
  readonly burnedAtoms: bigint;
  readonly updatedAt: string;
  readonly rawHash: string;
}

export function parseLumensSupply(raw: unknown): LumensSupplyRead {
  const d = LumensSchema.parse(raw);
  const totalSupplyAtoms = decimalToAtoms(d.totalSupply, DECIMAL_7);
  const circulatingSupplyAtoms = decimalToAtoms(d.circulatingSupply, DECIMAL_7);
  const burnedAtoms = decimalToAtoms(d.burnedLumens, DECIMAL_7);
  if (totalSupplyAtoms === null || circulatingSupplyAtoms === null || burnedAtoms === null) {
    throw new Error("INVALID_LUMENS_SUPPLY");
  }
  // "total" means what exists now. If the page ever starts counting the burned lumens again, take nothing.
  const issued = decimalToAtoms(d.originalSupply, DECIMAL_7)! + decimalToAtoms(d.inflationLumens, DECIMAL_7)!;
  if (totalSupplyAtoms !== issued - burnedAtoms || circulatingSupplyAtoms > totalSupplyAtoms) {
    throw new Error("INCONSISTENT_LUMENS_SUPPLY");
  }
  return {
    totalSupplyAtoms,
    circulatingSupplyAtoms,
    burnedAtoms,
    updatedAt: d.updatedAt,
    rawHash: sha256Hex(JSON.stringify(d)),
  };
}

export async function fetchLumensSupply(options: SafeFetchOptions = {}): Promise<LumensSupplyRead> {
  return parseLumensSupply(await safeFetchJson("https://dashboard.stellar.org/api/v3/lumens", options));
}

export type StellarNetworkStatus = "OPERATIONAL" | "MINOR" | "MAJOR" | "UNKNOWN";

const StatusSchema = z.object({
  status: z.object({
    indicator: z.string(),
  }),
});

/** Maps status.stellar.org indicator to one of four closed words. External prose is discarded. */
export function parseStellarStatus(raw: unknown): { readonly state: StellarNetworkStatus; readonly rawHash: string } {
  const parsed = StatusSchema.safeParse(raw);
  if (!parsed.success) return { state: "UNKNOWN", rawHash: sha256Hex("INVALID_STATUS") };
  const indicator = parsed.data.status.indicator;
  const state: StellarNetworkStatus =
    indicator === "none" ? "OPERATIONAL"
      : indicator === "minor" ? "MINOR"
        : indicator === "major" || indicator === "critical" ? "MAJOR"
          : "UNKNOWN";
  return { state, rawHash: sha256Hex(indicator) };
}

export async function fetchStellarStatus(options: SafeFetchOptions = {}): Promise<{ readonly state: StellarNetworkStatus; readonly rawHash: string }> {
  return parseStellarStatus(await safeFetchJson("https://status.stellar.org/api/v2/summary.json", options));
}
