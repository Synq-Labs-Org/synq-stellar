/**
 * Exact bigint mirror of contracts/venue-spectra (price.rs and the fill planning in lib.rs). No floats. Rates
 * come from developer-placed orders: they describe what our own liquidity would pay, never a market.
 */
export const ONE = 10n ** 18n;
export const YEAR = 31_536_000n;
export const BPS = 10_000n;

const slack = (x: bigint): bigint => x / 1_000_000_000n + 2n;
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const min = (...v: bigint[]): bigint => v.reduce((a, b) => (b < a ? b : a));

/** Lower bound of (1 + rate)^(secs / year), 1e18 fixed point. */
export function factor(rate: bigint, secs: bigint): bigint {
  if (rate < 0n || rate > ONE || secs < 0n) throw new RangeError("rate in [0, 1e18] and secs >= 0");
  const z = (rate * ONE) / (2n * ONE + rate);
  const z2 = (z * z) / ONE;
  let ln = 0n;
  for (let term = z, k = 1n; term > 0n; k += 2n) {
    ln += term / k;
    term = (term * z2) / ONE;
  }
  const x = (2n * ln * secs) / YEAR;
  let sum = ONE;
  for (let term = ONE, n = 1n; term > 0n; n += 1n) {
    term = (term * x) / ONE / n;
    sum += term;
  }
  return sum;
}

export interface Pricing {
  /** Base per wrapper share unit, 1e27 (PT `pricing_data`). */
  readonly ibtRate: bigint;
  /** Base per PT unit at maturity, 1e18. */
  readonly face: bigint;
  readonly maturity: bigint;
  readonly feeRate: bigint;
  readonly now: bigint;
}

/** Wrapper shares per PT, 1e18, at an implied annual rate. */
export function priceInShares(p: Pricing, rate: bigint): bigint {
  const inBase = (p.face * ONE) / factor(rate, p.maturity - p.now);
  return (inBase * ONE) / (p.ibtRate / 1_000_000_000n);
}

/** The venue's conservative value of PT before maturity: `redeemable` discounted at its rate ceiling. */
export function floorValue(redeemable: bigint, maxImpliedRate: bigint, now: bigint, maturity: bigint): bigint {
  if (now >= maturity) return redeemable;
  const f = factor(maxImpliedRate, maturity - now);
  return (redeemable * ONE) / (f + slack(f));
}

export interface ListedOrder {
  readonly impliedRate: bigint;
  /** What the maker can fill now, in the maker's token: PT when selling PT, wrapper shares when buying it. */
  readonly fillable: bigint;
  readonly expiry: bigint;
}

export interface Quote {
  /** Shares spent (enter) or PT sold (exit). */
  readonly in: bigint;
  /** PT bought (enter) or shares received (exit). */
  readonly out: bigint;
  /** `out` less the caller's slippage allowance, rounded down. */
  readonly minOut: bigint;
  /** False when the listed orders cannot absorb the whole input. */
  readonly complete: boolean;
  readonly liquidity: "DEVELOPER_CONTROLLED";
}

function quote(spent: bigint, out: bigint, budget: bigint, slippageBps: bigint): Quote {
  if (slippageBps < 0n || slippageBps >= BPS) throw new RangeError("slippage in [0, 10000) bps");
  return {
    in: spent,
    out,
    minOut: (out * (BPS - slippageBps)) / BPS,
    complete: budget - spent <= budget / 1_000_000n + 8n,
    liquidity: "DEVELOPER_CONTROLLED",
  };
}

/** Wrapper shares in, PT out. `offers` best first, as the venue lists them. */
export function quoteEnter(p: Pricing, offers: readonly ListedOrder[], shares: bigint, slippageBps: bigint): Quote {
  let left = shares;
  let out = 0n;
  for (const o of offers) {
    if (o.expiry <= p.now || o.fillable === 0n || left <= 2n) continue;
    const q = priceInShares(p, (o.impliedRate * (ONE - p.feeRate)) / ONE);
    const price = q + slack(q);
    const take = min(o.fillable, ((left - 2n) * ONE) / price);
    if (take <= 0n) continue;
    left -= min(ceilDiv(take * price, ONE) + 2n, left);
    out += take;
  }
  return quote(shares - left, out, shares, slippageBps);
}

/** PT in, wrapper shares out. `bids` best first. `out` is what the venue asks the bids for. */
export function quoteExit(p: Pricing, bids: readonly ListedOrder[], pt: bigint, slippageBps: bigint): Quote {
  let left = pt;
  let out = 0n;
  for (const o of bids) {
    if (o.expiry <= p.now || o.fillable === 0n || left <= 4n) continue;
    const q = priceInShares(p, (o.impliedRate * (ONE + p.feeRate)) / ONE);
    const price = q - slack(q);
    const take = min(o.fillable, ((left - 4n) * price) / ONE);
    if (take <= 0n) continue;
    left -= min(ceilDiv(take * ONE, price) + 4n, left);
    out += take;
  }
  return quote(pt - left, out, pt, slippageBps);
}
