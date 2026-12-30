/**
 * Pure joining rule for mainnet price feeds (whole numbers only, 18 decimals).
 * Reflector leads; RedStone and Chainlink witness within 100 bps. Never an average.
 * Ages always use ledger time, never the server's wall clock.
 */

export type FeedSourceName = "REFLECTOR" | "REDSTONE" | "CHAINLINK";

export interface FeedReading {
  readonly source: FeedSourceName;
  /** Positive integer price as a decimal string (or bigint). */
  readonly atoms: bigint;
  readonly decimals: number;
  /** Feed timestamp in unix seconds. */
  readonly feedTime: bigint;
  /** Raw ledger close time in unix seconds. */
  readonly ledgerTime: bigint;
  readonly ledger: number;
  /** sha256 hex digest of the raw return value. */
  readonly rawHash: string;
}

export interface RejectedFeed {
  readonly source: FeedSourceName;
  readonly reason: string;
}

export const JOIN_SCALE_DECIMALS = 18;
export const REFLECTOR_MAX_AGE_SECS = 900n;
export const WITNESS_MAX_AGE_SECS = 90_000n;
export const MAX_FUTURE_SKEW_SECS = 60n;
export const AGREE_MAX_BPS = 100n;
export const DEPTH_MAX_BPS = 300n;
export const MIN_SINGLE_MARKET_VOLUME_ATOMS = 10_000_0000000n; // 10,000 USDC at 7 decimals

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);

export function scaleTo18(atoms: bigint, decimals: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) return null;
  if (atoms <= 0n) return null;
  if (decimals === 18) return atoms;
  if (decimals < 18) return atoms * 10n ** BigInt(18 - decimals);
  return atoms / 10n ** BigInt(decimals - 18);
}

/** Exact integer bps check: abs(a - b) * 10000 <= maxBps * min(a, b). */
export function withinBps(a: bigint, b: bigint, maxBps: bigint): boolean {
  if (a <= 0n || b <= 0n || maxBps < 0n) return false;
  return abs(a - b) * 10_000n <= maxBps * minBig(a, b);
}

export type JoinedPriceResult =
  | {
    readonly status: "OK";
    readonly network: "MAIN";
    readonly source: FeedSourceName;
    readonly price18: bigint;
    readonly feedTime: bigint;
    readonly ageSeconds: bigint;
    readonly stale: boolean;
    readonly witnesses: readonly FeedSourceName[];
    readonly rejected: readonly RejectedFeed[];
  }
  | {
    readonly status: "DISAGREE";
    readonly network: "MAIN";
    readonly reason: "SOURCES_DISAGREE";
    readonly rejected: readonly RejectedFeed[];
  }
  | {
    readonly status: "NOT_KNOWN";
    readonly network: "MAIN";
    readonly reason: "NO_FEEDS" | "NO_WITNESS";
    readonly rejected: readonly RejectedFeed[];
  };

interface UsableFeed {
  readonly source: FeedSourceName;
  readonly price18: bigint;
  readonly feedTime: bigint;
  readonly ageSeconds: bigint;
}

/**
 * Joins Reflector (leader), RedStone and Chainlink (witnesses).
 * 1. Scale to 18 decimals. Reject zero, negative, or future > ledgerTime + 60 s.
 * 2. Reflector usable when age <= 900 s (against ledgerTime).
 * 3. RedStone and Chainlink usable when age <= 90,000 s (against ledgerTime).
 * 4. Leader + at least one witness within 100 bps -> print leader's own figure (never an average).
 * 5. Leader usable + witness(es) present, none within 100 bps -> DISAGREE (no figure).
 * 6. Leader unusable + both witnesses within 100 bps -> print RedStone's figure with its own time, marked stale past 900 s.
 */
export function joinPriceFeeds(
  readings: readonly FeedReading[],
  ledgerTime: bigint,
): JoinedPriceResult {
  const rejected: RejectedFeed[] = [];
  const usable = new Map<FeedSourceName, UsableFeed>();

  for (const r of readings) {
    if (r.atoms <= 0n) {
      rejected.push({ source: r.source, reason: "NON_POSITIVE_PRICE" });
      continue;
    }
    if (r.feedTime <= 0n) {
      rejected.push({ source: r.source, reason: "BAD_TIMESTAMP" });
      continue;
    }
    if (r.feedTime > ledgerTime + MAX_FUTURE_SKEW_SECS) {
      rejected.push({ source: r.source, reason: "FUTURE_TIMESTAMP" });
      continue;
    }
    const price18 = scaleTo18(r.atoms, r.decimals);
    if (price18 === null || price18 <= 0n) {
      rejected.push({ source: r.source, reason: "BAD_DECIMALS" });
      continue;
    }
    const ageSeconds = ledgerTime > r.feedTime ? ledgerTime - r.feedTime : 0n;
    const maxAge = r.source === "REFLECTOR" ? REFLECTOR_MAX_AGE_SECS : WITNESS_MAX_AGE_SECS;
    if (ageSeconds > maxAge) {
      rejected.push({ source: r.source, reason: "STALE_FEED" });
      continue;
    }
    usable.set(r.source, { source: r.source, price18, feedTime: r.feedTime, ageSeconds });
  }

  const leader = usable.get("REFLECTOR");
  const redstone = usable.get("REDSTONE");
  const chainlink = usable.get("CHAINLINK");
  const witnesses = [redstone, chainlink].filter((x): x is UsableFeed => x !== undefined);

  if (leader) {
    if (witnesses.length === 0) {
      return { status: "NOT_KNOWN", network: "MAIN", reason: "NO_WITNESS", rejected };
    }
    const agreeing = witnesses.filter((w) => withinBps(leader.price18, w.price18, AGREE_MAX_BPS));
    if (agreeing.length === 0) {
      return { status: "DISAGREE", network: "MAIN", reason: "SOURCES_DISAGREE", rejected };
    }
    return {
      status: "OK",
      network: "MAIN",
      source: "REFLECTOR",
      price18: leader.price18,
      feedTime: leader.feedTime,
      ageSeconds: leader.ageSeconds,
      stale: false,
      witnesses: agreeing.map((w) => w.source),
      rejected,
    };
  }

  if (redstone && chainlink) {
    if (!withinBps(redstone.price18, chainlink.price18, AGREE_MAX_BPS)) {
      return { status: "DISAGREE", network: "MAIN", reason: "SOURCES_DISAGREE", rejected };
    }
    return {
      status: "OK",
      network: "MAIN",
      source: "REDSTONE",
      price18: redstone.price18,
      feedTime: redstone.feedTime,
      ageSeconds: redstone.ageSeconds,
      stale: redstone.ageSeconds > REFLECTOR_MAX_AGE_SECS,
      witnesses: ["CHAINLINK"],
      rejected,
    };
  }

  return { status: "NOT_KNOWN", network: "MAIN", reason: "NO_FEEDS", rejected };
}

/**
 * Single-market coins (like AQUA) require at least 10,000 USDC daily volume and a 100-USDC sell quote
 * within 300 bps of the feed price.
 */
export function checkSingleMarketDepth(
  feedPrice18: bigint,
  lastDayVolumeUsdcAtoms: bigint,
  sellPrice18: bigint,
): { readonly status: "ONE_MARKET_ONLY" | "NOT_KNOWN"; readonly reason: string | null } {
  if (lastDayVolumeUsdcAtoms < MIN_SINGLE_MARKET_VOLUME_ATOMS) {
    return { status: "NOT_KNOWN", reason: "THIN_VOLUME" };
  }
  if (!withinBps(feedPrice18, sellPrice18, DEPTH_MAX_BPS)) {
    return { status: "NOT_KNOWN", reason: "DEPTH_MISMATCH" };
  }
  return { status: "ONE_MARKET_ONLY", reason: null };
}
