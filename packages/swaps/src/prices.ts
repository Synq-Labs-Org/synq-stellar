/** Two independent XLM/USD and USDC/USD price sets, checked for freshness, positivity and agreement. */
import { I128_MAX, Refusal } from "@sync-stellar/domain";

export const BPS = 10_000n;
export const MAX_FEED_DEVIATION_BPS = 200n;
export const MAX_PRICE_DEVIATION_BPS = 200n;
export const REFLECTOR_MAX_AGE_SECONDS = 600n;
export const CHAINLINK_XLM_MAX_AGE_SECONDS = 14_400n;
export const CHAINLINK_USDC_MAX_AGE_SECONDS = 90_000n;
export const MAX_FUTURE_SKEW_SECONDS = 60n;
export const REFLECTOR_DECIMALS = 14;
export const CHAINLINK_DECIMALS = 18;

export interface Rate {
  readonly num: bigint;
  readonly den: bigint;
}

export interface PricePoint {
  /** Positive integer price in atoms. */
  readonly atoms: bigint;
  readonly decimals: number;
  /** Feed timestamp, unix seconds. */
  readonly feedTime: bigint;
}

export interface PriceSet {
  readonly xlmUsd: PricePoint;
  readonly usdcUsd: PricePoint;
  /** Local wall clock when the reads were made, unix seconds. */
  readonly observedTime: bigint;
  /** Ledger close time of the reads, unix seconds. */
  readonly ledgerTime: bigint;
}

export interface SwapPrices {
  readonly reflector: PriceSet;
  readonly chainlink: PriceSet;
}

export type Direction = "XLM_TO_USDC" | "USDC_TO_XLM";

export function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x;
}

export function reduceRate(num: bigint, den: bigint): Rate {
  if (typeof num !== "bigint" || typeof den !== "bigint" || num <= 0n || den <= 0n) {
    throw new Refusal("PRICE_INVALID", { reason: "rate_not_positive" });
  }
  const g = gcd(num, den);
  return Object.freeze({ num: num / g, den: den / g });
}

export const lowerRate = (a: Rate, b: Rate): Rate => (a.num * b.den <= b.num * a.den ? a : b);

/** Refuses when the two rates differ by more than `maxBps` of the lower one. Exact integer cross-multiplication. */
export function checkRateDivergence(a: Rate, b: Rate, maxBps: bigint = MAX_FEED_DEVIATION_BPS): void {
  const left = a.num * b.den;
  const right = b.num * a.den;
  const low = left <= right ? left : right;
  const high = left <= right ? right : left;
  if ((high - low) * BPS > low * maxBps) {
    throw new Refusal("PRICE_DIVERGENCE", { maxBps: maxBps.toString() });
  }
}

function checkedPoint(point: PricePoint | null | undefined, field: string, decimals: number): PricePoint {
  if (!point || typeof point !== "object") throw new Refusal("PRICE_MISSING", { field });
  if (typeof point.atoms !== "bigint") throw new Refusal("PRICE_INVALID", { field, reason: "atoms_not_bigint" });
  if (point.atoms <= 0n) throw new Refusal("PRICE_INVALID", { field, reason: "non_positive" });
  if (point.atoms > I128_MAX) throw new Refusal("PRICE_INVALID", { field, reason: "overflow" });
  if (point.decimals !== decimals) {
    throw new Refusal("PRICE_INVALID", { field, reason: "decimals", expected: String(decimals), actual: String(point.decimals) });
  }
  if (typeof point.feedTime !== "bigint" || point.feedTime <= 0n) {
    throw new Refusal("PRICE_INVALID", { field, reason: "bad_feed_time" });
  }
  return point;
}

function checkedSet(set: PriceSet | null | undefined, source: string, decimals: number): PriceSet {
  if (!set || typeof set !== "object") throw new Refusal("PRICE_MISSING", { source });
  if (typeof set.observedTime !== "bigint" || set.observedTime <= 0n) {
    throw new Refusal("PRICE_INVALID", { source, reason: "bad_observed_time" });
  }
  if (typeof set.ledgerTime !== "bigint" || set.ledgerTime <= 0n) {
    throw new Refusal("PRICE_INVALID", { source, reason: "bad_ledger_time" });
  }
  checkedPoint(set.xlmUsd, `${source}.xlmUsd`, decimals);
  checkedPoint(set.usdcUsd, `${source}.usdcUsd`, decimals);
  return set;
}

function checkFreshness(
  point: PricePoint,
  field: string,
  maxAge: bigint,
  effectiveNow: bigint,
  ledgerTime: bigint,
  quoteCloseTime: bigint,
): void {
  const ledgerBound = ledgerTime > quoteCloseTime ? ledgerTime : quoteCloseTime;
  if (point.feedTime > ledgerBound + MAX_FUTURE_SKEW_SECONDS) {
    throw new Refusal("PRICE_INVALID", { field, reason: "future_timestamp" });
  }
  const age = effectiveNow > point.feedTime ? effectiveNow - point.feedTime : 0n;
  if (age > maxAge) {
    throw new Refusal("PRICE_STALE", { field, maxAge: maxAge.toString(), age: age.toString() });
  }
}

/** Directional execution rate: output atoms per input atom. Both tokens have 7 decimals. */
export function directionalRate(set: PriceSet, direction: Direction, decimals: number): Rate {
  const checked = checkedSet(set, direction === "XLM_TO_USDC" ? "prices" : "prices", decimals);
  if (direction === "XLM_TO_USDC") return reduceRate(checked.xlmUsd.atoms, checked.usdcUsd.atoms);
  if (direction === "USDC_TO_XLM") return reduceRate(checked.usdcUsd.atoms, checked.xlmUsd.atoms);
  throw new Refusal("DIRECTION_INVALID", { direction: String(direction) });
}

/**
 * Validates both price sets against the quote's ledger time and the caller's clock, checks freshness limits and
 * returns both directional feed rates plus the two-sided bounds that keep the finished price within
 * `MAX_PRICE_DEVIATION_BPS` of BOTH feeds: lower = higher feed * 9800/10000 and upper = lower feed * 10200/10000.
 */
export function resolveOracleRate(
  prices: SwapPrices | null | undefined,
  direction: Direction,
  now: bigint,
  quoteCloseTime: bigint,
): { reflectorRate: Rate; chainlinkRate: Rate; lower: Rate; upper: Rate; effectiveNow: bigint } {
  if (!prices || typeof prices !== "object") throw new Refusal("PRICE_MISSING", { source: "prices" });
  if (typeof now !== "bigint" || now <= 0n) throw new Refusal("CLOCK_INVALID");
  if (typeof quoteCloseTime !== "bigint" || quoteCloseTime <= 0n) throw new Refusal("QUOTE_INVALID", { reason: "close_time" });
  const reflector = checkedSet(prices.reflector, "reflector", REFLECTOR_DECIMALS);
  const chainlink = checkedSet(prices.chainlink, "chainlink", CHAINLINK_DECIMALS);

  let effectiveNow = now;
  for (const t of [quoteCloseTime, reflector.observedTime, reflector.ledgerTime, chainlink.observedTime, chainlink.ledgerTime]) {
    if (t > effectiveNow) effectiveNow = t;
  }
  checkFreshness(reflector.xlmUsd, "reflector.xlmUsd", REFLECTOR_MAX_AGE_SECONDS, effectiveNow, reflector.ledgerTime, quoteCloseTime);
  checkFreshness(reflector.usdcUsd, "reflector.usdcUsd", REFLECTOR_MAX_AGE_SECONDS, effectiveNow, reflector.ledgerTime, quoteCloseTime);
  checkFreshness(chainlink.xlmUsd, "chainlink.xlmUsd", CHAINLINK_XLM_MAX_AGE_SECONDS, effectiveNow, chainlink.ledgerTime, quoteCloseTime);
  checkFreshness(chainlink.usdcUsd, "chainlink.usdcUsd", CHAINLINK_USDC_MAX_AGE_SECONDS, effectiveNow, chainlink.ledgerTime, quoteCloseTime);

  const reflectorRate = directionalRate({ ...reflector }, direction, REFLECTOR_DECIMALS);
  const chainlinkRate = directionalRate({ ...chainlink }, direction, CHAINLINK_DECIMALS);
  checkRateDivergence(reflectorRate, chainlinkRate, MAX_FEED_DEVIATION_BPS);
  const reflectedHigh = reflectorRate.num * chainlinkRate.den >= chainlinkRate.num * reflectorRate.den;
  const high = reflectedHigh ? reflectorRate : chainlinkRate;
  const low = reflectedHigh ? chainlinkRate : reflectorRate;
  const lower = reduceRate(high.num * (BPS - MAX_PRICE_DEVIATION_BPS), high.den * BPS);
  const upper = reduceRate(low.num * (BPS + MAX_PRICE_DEVIATION_BPS), low.den * BPS);
  return { reflectorRate, chainlinkRate, lower, upper, effectiveNow };
}
