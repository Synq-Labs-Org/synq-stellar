/**
 * The XLM price in USDC that a mixed group may use: both feeds usable at once and close to each other, the band between
 * them widened by a haircut. A priced deposit values what the vault holds at the top of the band and what comes in at
 * the bottom. The band is never an average and never one source alone.
 */
import { BPS, refuse, type Fraction } from "./math.ts";

export const MAX_FUTURE_SKEW = 60n;
export const MAX_REFLECTOR_AGE = 600n;
export const MAX_CHAINLINK_XLM_AGE = 14_400n;
export const MAX_CHAINLINK_USDC_AGE = 90_000n;
export const MAX_DIVERGENCE_BPS = 200n;
export const MIN_HAIRCUT_BPS = 200n;
export const MAX_HAIRCUT_BPS = 2_000n;
/** Scale of the mandate's absolute price bounds (USDC per XLM). */
export const BOUND_SCALE = 10_000_000n;
/** A larger raw oracle answer is refused, which keeps every product in range. */
export const MAX_RAW_PRICE = 10n ** 30n;

export interface Reading {
  readonly price: bigint;
  readonly timestamp: bigint;
}

/** Latest records. Reflector answers both symbols with 14 decimals, Chainlink both feeds with 18. */
export interface Feeds {
  readonly reflectorXlm: Reading | null;
  readonly reflectorUsdc: Reading | null;
  readonly chainlinkXlm: Reading | null;
  readonly chainlinkUsdc: Reading | null;
}

export interface PriceTerms {
  readonly reflectorMaxAge: bigint;
  readonly xlmMaxAge: bigint;
  readonly usdcMaxAge: bigint;
  readonly maxDivergenceBps: bigint;
  readonly haircutBps: bigint;
  /** USDC per XLM, scaled by BOUND_SCALE. */
  readonly minRate: bigint;
  readonly maxRate: bigint;
}

export interface Band {
  readonly lo: Fraction;
  readonly hi: Fraction;
}

function fresh(r: Reading | null, now: bigint, maxAge: bigint): bigint {
  if (r === null) refuse("PriceMissing");
  if (r.price <= 0n || r.price > MAX_RAW_PRICE || r.timestamp > now + MAX_FUTURE_SKEW) refuse("PriceInvalid");
  if (now - r.timestamp > maxAge) refuse("PriceStale");
  return r.price;
}

export function priceBand(feeds: Feeds, terms: PriceTerms, now: bigint): Band {
  const a: Fraction = {
    num: fresh(feeds.reflectorXlm, now, terms.reflectorMaxAge),
    den: fresh(feeds.reflectorUsdc, now, terms.reflectorMaxAge),
  };
  const b: Fraction = {
    num: fresh(feeds.chainlinkXlm, now, terms.xlmMaxAge),
    den: fresh(feeds.chainlinkUsdc, now, terms.usdcMaxAge),
  };
  const aLow = a.num * b.den <= b.num * a.den;
  const low = aLow ? a : b;
  const high = aLow ? b : a;
  // (high - low) / low <= maxDivergence
  if ((high.num * low.den - low.num * high.den) * BPS > low.num * high.den * terms.maxDivergenceBps) {
    refuse("PriceDivergence");
  }
  if (low.num * BOUND_SCALE < terms.minRate * low.den || high.num * BOUND_SCALE > terms.maxRate * high.den) {
    refuse("PriceOutOfBounds");
  }
  return {
    lo: { num: low.num * (BPS - terms.haircutBps), den: low.den * BPS },
    hi: { num: high.num * (BPS + terms.haircutBps), den: high.den * BPS },
  };
}
