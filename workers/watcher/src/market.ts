/**
 * One round of real-market reading. Every source is its own job: it can fail, or be switched off, without holding up
 * another, and it gets a sign of life only for a good reading of its own, dated by the chain's clock.
 */
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  buildMissingDayRow, CHAINLINK_FEEDS_MAINNET, fetchAllHorizonXlmCloses, fetchHorizonDailyCloses, fetchHorizonLedgerTime,
  fetchIssuerFlags, fetchLumensSupply, fetchMoodDays, fetchStellarStatus, joinPriceFeeds, latestLedgerTime, MAINNET_ASSETS,
  readAgreedFromTwoRpcs, readChainlinkMainnet, readRedStoneFeedMainnet, readRedStoneSep40Mainnet, readReflectorMainnet,
  REDSTONE_FEEDS_MAINNET, safeFetchText, TOML_MAX_BYTES, utcDayFromUnixSeconds,
  type FeedReading, type MainnetRpc, type ReadOutcome, type SafeFetchOptions,
} from "@sync-stellar/market-reader";
import { knownCoinById, verifyTomlListing } from "@sync-stellar/registry/known-coins";
import {
  hasCoinRead, MARKET_LOCK_KEY, markSourceGood, readCoinDaySpan, readLastFeedByDay, readSwitches, recordWatcherBeat,
  storeCoinDay, storeCoinPrice, storeCoinPriceIssue, storeIssuerFlags, storeLumensSupply, storeMoodDay,
  storeNetworkStatus, storeTomlCheck, withTryAdvisoryLock,
} from "./store.ts";

const HOUR = 3_600n;
const DAY = 86_400n;
/** A day with no close is written off as MISSING only after four hourly tries from 00:20 UTC. */
const WRITE_OFF_AFTER = 4n * HOUR + 1_200n;
/** Longer asleep than this and the whole record is read again rather than the newest week. */
const FAR_BEHIND_DAYS = 5;

type Feed = "reflector" | "redstone" | "chainlink";
const FEEDS: readonly Feed[] = ["reflector", "redstone", "chainlink"];

interface Rpc { readonly label: string; readonly server: MainnetRpc }

export interface MarketDeps {
  readonly mainnetRpcs: readonly [Rpc, Rpc];
  /** How the public pages are fetched. Tests give recorded answers. */
  readonly web?: SafeFetchOptions;
  readonly log: (line: string) => void;
  readonly signal?: AbortSignal;
  readonly intervalMs?: number;
}

/** By job, the chain time of the last try: what a failed job waits on before it tries again. */
export interface MarketMemory { readonly tries: Map<string, bigint> }
export const newMarketMemory = (): MarketMemory => ({ tries: new Map() });

export interface MarketTickResult {
  readonly acquired: boolean;
  /** What gave a good reading this round, sorted. */
  readonly good: readonly string[];
  readonly prices: number;
  readonly days: number;
  readonly mood: number;
}

interface Round {
  readonly client: PoolClient;
  readonly deps: MarketDeps;
  readonly web: SafeFetchOptions;
  readonly memory: MarketMemory;
  readonly on: (scope: string) => boolean;
  /** The chain's time now, unix seconds. */
  readonly now: bigint;
  readonly good: Set<string>;
  readonly count: { prices: number; days: number; mood: number };
}

const message = (error: unknown): string => String((error as Error)?.message ?? error).split("\n")[0]!;

function due(round: Round, job: string, every: bigint): boolean {
  const last = round.memory.tries.get(job);
  if (last !== undefined && round.now - last < every) return false;
  round.memory.tries.set(job, round.now);
  return true;
}

const COINS = [
  { symbol: "XLM", coinId: MAINNET_ASSETS.XLM.coinId, contract: MAINNET_ASSETS.XLM.contract },
  { symbol: "USDC", coinId: MAINNET_ASSETS.USDC.coinId, contract: MAINNET_ASSETS.USDC.contract },
  { symbol: "BTC", coinId: "bitcoin:native", contract: null },
  { symbol: "ETH", coinId: "ethereum:native", contract: null },
] as const;

function feedRead(feed: Feed, coin: (typeof COINS)[number]): { readonly source: string; readonly read: (s: MainnetRpc) => Promise<ReadOutcome> } | null {
  if (feed === "reflector") return { source: "reflector-mainnet-cex", read: (s) => readReflectorMainnet(s, coin.symbol) };
  if (feed === "redstone") {
    return coin.symbol === "BTC" || coin.symbol === "ETH"
      ? { source: "redstone-mainnet-feed", read: (s) => readRedStoneFeedMainnet(s, REDSTONE_FEEDS_MAINNET[coin.symbol]) }
      : { source: "redstone-mainnet-sep40", read: (s) => readRedStoneSep40Mainnet(s, coin.contract) };
  }
  if (coin.symbol !== "XLM" && coin.symbol !== "USDC") return null;
  const pin = CHAINLINK_FEEDS_MAINNET[coin.symbol];
  return { source: "chainlink-mainnet", read: (s) => readChainlinkMainnet(s, pin) };
}

async function prices(round: Round): Promise<void> {
  const { client, deps } = round;
  const [a, b] = deps.mainnetRpcs;
  const both = [a.label, b.label].sort().join("+");
  /** Per feed: whether every coin it covers was read, and the chain time of the oldest of those readings. */
  const feeds = new Map<Feed, { all: boolean; at: bigint | null }>();

  for (const coin of COINS) {
    const agreed: FeedReading[] = [];
    for (const feed of FEEDS) {
      const spec = round.on(feed) ? feedRead(feed, coin) : null;
      if (!spec) continue;
      if (deps.signal?.aborted) return;
      const state = feeds.get(feed) ?? { all: true, at: null };
      feeds.set(feed, state);
      const res = await readAgreedFromTwoRpcs(a, b, spec.read);
      if (res.status !== "OK" || !res.reading) {
        state.all = false;
        deps.log(`${feed} ${coin.symbol}: ${res.status} ${res.reason ?? ""}`);
        continue;
      }
      const reading = res.reading;
      if (state.at === null || reading.ledgerTime < state.at) state.at = reading.ledgerTime;
      agreed.push(reading);
      if (await storeCoinPrice(client, coin.coinId, spec.source, res.rpcLabel, reading)) round.count.prices++;
    }
    if (agreed.length === 0) continue;

    // Ages are counted from the newest ledger seen, which may be later than the one the round began with.
    const at = agreed.reduce((t, r) => (r.ledgerTime > t ? r.ledgerTime : t), round.now);
    const joined = joinPriceFeeds(agreed, at);
    if (joined.status === "OK") {
      const leader = agreed.find((r) => r.source === joined.source)!;
      const ledBy = joined.source.toLowerCase() as Feed;
      if (await storeCoinPrice(client, coin.coinId, "joined", both, leader, ledBy)) round.count.prices++;
    } else if (joined.status === "DISAGREE") {
      const newest = agreed.reduce((t, r) => (r.feedTime > t ? r.feedTime : t), 0n);
      await storeCoinPriceIssue(client, coin.coinId, "joined", both, newest, 18, "DISAGREE");
      deps.log(`${coin.symbol}: the feeds disagree, no figure`);
    }
  }

  const staleAfter = Math.max(900, Math.ceil(((deps.intervalMs ?? 300_000) * 3) / 1000));
  for (const [feed, state] of feeds) {
    if (!state.all || state.at === null) continue;
    await markSourceGood(client, feed, state.at, staleAfter);
    round.good.add(feed);
  }
}

async function status(round: Round): Promise<void> {
  const read = await fetchStellarStatus(round.web);
  await storeNetworkStatus(round.client, read.state, read.rawHash, round.now);
  round.good.add("status");
}

const dayNumber = (day: string): number => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
const dayName = (n: number): string => new Date(n * 86_400_000).toISOString().slice(0, 10);

/** MISSING rows for days that have no row at all, so that a hole is stated and never filled in. */
async function writeOffDays(round: Round): Promise<void> {
  const coin = MAINNET_ASSETS.XLM.coinId;
  const { days } = await readCoinDaySpan(round.client, coin);
  const first = [...days][0];
  if (first === undefined) return;
  const yesterday = dayNumber(utcDayFromUnixSeconds(round.now - DAY));
  const last = round.now % DAY >= WRITE_OFF_AFTER ? yesterday : yesterday - 1;
  for (let n = dayNumber(first) + 1; n <= last; n++) {
    if (days.has(dayName(n))) continue;
    if (await storeCoinDay(round.client, buildMissingDayRow(coin, dayName(n)))) round.count.days++;
  }
}

async function dailyCloses(round: Round): Promise<void> {
  const { client, web, now } = round;
  const coin = MAINNET_ASSETS.XLM.coinId;
  const yesterday = utcDayFromUnixSeconds(now - DAY);
  const { newest } = await readCoinDaySpan(client, coin);
  // Hourly until yesterday is held, then every six hours, since Horizon may still rewrite it.
  if (!due(round, "closes", newest === yesterday ? 6n * HOUR : HOUR)) return;
  try {
    const options = { ...web, ledgerTimeSecs: now, lastFeedByDay: await readLastFeedByDay(client, coin) };
    const far = newest === null || dayNumber(yesterday) - dayNumber(newest) > FAR_BEHIND_DAYS;
    const found = far ? await fetchAllHorizonXlmCloses(options) : await fetchHorizonDailyCloses({ ...options, limit: 7 });
    for (const row of found) {
      if (await storeCoinDay(client, row)) round.count.days++;
    }
    if ((await readCoinDaySpan(client, coin)).newest === yesterday) {
      await markSourceGood(client, "horizon", now, 30 * 3600);
      round.good.add("horizon");
    }
  } finally {
    await writeOffDays(round);
  }
}

async function issuerFlags(round: Round): Promise<void> {
  const usdc = knownCoinById(MAINNET_ASSETS.USDC.coinId);
  if (!usdc?.issuer) return;
  if (await hasCoinRead(round.client, usdc.id, "ISSUER_FLAGS", round.now - (round.now % DAY))) return;
  if (!due(round, "flags", HOUR)) return;
  const flags = await fetchIssuerFlags(usdc.issuer, round.web);
  await storeIssuerFlags(round.client, usdc.id, flags, usdc.homeDomain, round.now);
}

async function supply(round: Round): Promise<void> {
  if (await hasCoinRead(round.client, MAINNET_ASSETS.XLM.coinId, "SUPPLY", round.now - (round.now % DAY))) return;
  if (!due(round, "supply", HOUR)) return;
  await storeLumensSupply(round.client, await fetchLumensSupply(round.web), round.now);
  round.good.add("supply");
}

async function toml(round: Round): Promise<void> {
  const usdc = knownCoinById(MAINNET_ASSETS.USDC.coinId);
  if (!usdc?.homeDomain) return;
  if (await hasCoinRead(round.client, usdc.id, "STELLAR_TOML", round.now - 7n * DAY)) return;
  if (!due(round, "toml", HOUR)) return;
  const res = await safeFetchText(`https://${usdc.homeDomain}/.well-known/stellar.toml`, { ...round.web, maxBytes: TOML_MAX_BYTES });
  // A page that is down says nothing either way; only a page that answers can match or not.
  if (res.status !== 200) throw new Error(`HTTP_STATUS ${res.status}`);
  const matched = verifyTomlListing(usdc, res.text);
  const hash = createHash("sha256").update(`toml:${usdc.id}:${matched}`).digest("hex");
  await storeTomlCheck(round.client, usdc.id, matched, hash, round.now);
  round.good.add("toml");
}

async function mood(round: Round): Promise<void> {
  const { client, now } = round;
  const today = utcDayFromUnixSeconds(now);
  const held = await client.query("SELECT 1 FROM mood_days WHERE day = $1", [today]);
  if ((held.rowCount ?? 0) > 0 || !due(round, "mood", HOUR)) return;
  const count = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM mood_days");
  const rows = (await fetchMoodDays(count.rows[0]!.n < 30 ? 400 : 10, round.web)).filter((r) => r.day <= today);
  for (const row of rows) {
    if (await storeMoodDay(client, row)) round.count.mood++;
  }
  // A page that has stopped still answers: it is good only while its newest figure is today's or yesterday's.
  if ((rows.at(-1)?.day ?? "") >= utcDayFromUnixSeconds(now - DAY)) {
    await markSourceGood(client, "mood", now, 48 * 3600);
    round.good.add("mood");
  }
}

/** The switch that governs each job, and the job. */
const JOBS: readonly (readonly [string | null, string, (round: Round) => Promise<void>])[] = [
  [null, "prices", prices],
  ["status", "network status", status],
  ["horizon", "daily closes", dailyCloses],
  ["horizon", "issuer flags", issuerFlags],
  ["supply", "lumen supply", supply],
  ["toml", "stellar.toml", toml],
  ["mood", "mood", mood],
];

/** The newer of the two nodes' latest ledgers; Horizon's if neither answers. */
async function chainTime(deps: MarketDeps, on: (scope: string) => boolean): Promise<bigint | null> {
  const times = await Promise.all(deps.mainnetRpcs.map((r) => latestLedgerTime(r.server).then((t) => t.closeTime, () => null)));
  const known = times.filter((t): t is bigint => t !== null);
  if (known.length > 0) return known.reduce((a, b) => (a > b ? a : b));
  return on("horizon") ? fetchHorizonLedgerTime(deps.web).catch(() => null) : null;
}

export async function runMarketTick(pool: Pool, deps: MarketDeps, memory: MarketMemory): Promise<MarketTickResult> {
  const none = { good: [] as string[], prices: 0, days: 0, mood: 0 };
  const locked = await withTryAdvisoryLock(pool, MARKET_LOCK_KEY, async (client) => {
    const on = await readSwitches(client);
    if (!on("ALL")) return none;
    const now = await chainTime(deps, on);
    if (now === null) {
      deps.log("no chain time from any source: nothing can be dated, nothing read");
      return none;
    }
    const round: Round = {
      client, deps, memory, on, now, web: deps.web ?? {}, good: new Set(), count: { prices: 0, days: 0, mood: 0 },
    };
    for (const [scope, name, job] of JOBS) {
      if (deps.signal?.aborted) break;
      if (scope !== null && !on(scope)) continue;
      await job(round).catch((error: unknown) => deps.log(`${name} failed: ${message(error)}`));
    }
    if (round.good.size > 0) await recordWatcherBeat(client, Math.ceil(((deps.intervalMs ?? 300_000) * 3) / 1000));
    return { good: [...round.good].sort(), ...round.count };
  });
  return locked.acquired ? { acquired: true, ...locked.value } : { acquired: false, ...none };
}
