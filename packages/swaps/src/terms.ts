/** Pure swap-term construction and finished-swap verification. All amounts are integer atoms; no floats. */
import { Refusal, checkI128 } from "@sync-stellar/domain";
import type { PoolQuote } from "@sync-stellar/plugin-aquarius";
import {
  AQUARIUS_POOL, CONCENTRATED_RELEASE_HASH, DECIMALS, FEE_BPS, TICK_SPACING, TOKEN0, TOKEN1,
} from "@sync-stellar/plugin-aquarius/pins";
import {
  BPS, MAX_FEED_DEVIATION_BPS, MAX_PRICE_DEVIATION_BPS, type Direction, type Rate, type SwapPrices, resolveOracleRate,
} from "./prices.ts";

export type { Direction } from "./prices.ts";

/** Server limits for one swap request. */
export const MAX_SLIPPAGE_BPS = 500;
export const MAX_QUOTE_AGE_SECONDS = 60n;
export const DEFAULT_TERM_TTL_SECONDS = 60n;
export const MAX_TERM_TTL_SECONDS = 300n;
/** Both sides of the pool must hold at least 1,000 tokens (7 decimals). */
export const MIN_POOL_RESERVE_ATOMS = 1_000n * 10_000_000n;
/** A single trade may spend at most 10% of the input reserve and take at most 90% of the output reserve. */
export const MAX_POOL_INPUT_SHARE_BPS = 1_000n;
export const MAX_POOL_OUTPUT_SHARE_BPS = 9_000n;

const U64_MAX = (1n << 64n) - 1n;

export interface PriceBounds {
  /** Inclusive lower bound on output atoms per input atom. */
  readonly lower: Rate;
  /** Inclusive upper bound on output atoms per input atom. */
  readonly upper: Rate;
}

export interface SwapTerms {
  readonly version: 1;
  readonly kind: "SWAP";
  /** A swap is always its own visible step; a payment never converts quietly. */
  readonly visible: true;
  readonly pool: string;
  readonly codeHash: string;
  readonly direction: Direction;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly inIndex: 0 | 1;
  readonly outIndex: 0 | 1;
  readonly exactInput: bigint;
  readonly minOutput: bigint;
  readonly maxOutput: bigint;
  readonly priceBounds: PriceBounds;
  readonly reflectorRate: Rate;
  readonly chainlinkRate: Rate;
  readonly quotedOutput: bigint;
  readonly quoteDigest: string;
  readonly quotedLedger: number;
  readonly slippageBps: number;
  /** Unix seconds used for the quote-age check and expiry base. */
  readonly createdAt: bigint;
  /** Inclusive unix-seconds expiry: no finished swap may settle after this. */
  readonly expiry: bigint;
  readonly maxFeedDivergenceBps: number;
  readonly maxPriceDeviationBps: number;
}

export interface BuildTermsInput {
  readonly quote: PoolQuote;
  readonly prices: SwapPrices;
  /** The member's slippage limit in basis points, integer 0..500. */
  readonly slippageBps: number;
  /** Wall clock, unix seconds. */
  readonly now: bigint;
  /** Term lifetime from the later of now and the quote ledger close time. Default 60 s. */
  readonly ttlSeconds?: bigint;
}

export interface FinishedSwap {
  readonly pool: string;
  readonly codeHash: string;
  readonly direction: Direction;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly inIndex: number;
  readonly outIndex: number;
  /** Input atoms the swap actually consumed. */
  readonly inputAmount: bigint;
  /** Output atoms the recipient actually received. */
  readonly outputAmount: bigint;
  readonly ledger: number;
  /** Ledger close time of the settled swap, unix seconds. */
  readonly closeTime: bigint;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

function checkedAmount(value: unknown, field: string, allowZero = false): bigint {
  if (typeof value !== "bigint") throw new Refusal("AMOUNT_NOT_CANONICAL", { field });
  if (value === 0n && !allowZero) throw new Refusal("ZERO_AMOUNT", { field });
  if (value < 0n) throw new Refusal("AMOUNT_NEGATIVE", { field });
  return checkI128(value);
}

function checkSlippage(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new Refusal("SLIPPAGE_INVALID");
  if (value < 0) throw new Refusal("SLIPPAGE_INVALID", { reason: "negative" });
  if (value >= 10_000) throw new Refusal("SLIPPAGE_INVALID", { reason: "too_large" });
  if (value > MAX_SLIPPAGE_BPS) throw new Refusal("SLIPPAGE_INVALID", { reason: "above_limit", max: String(MAX_SLIPPAGE_BPS) });
  return value;
}

function checkQuoteShape(quote: PoolQuote | null | undefined, direction: Direction): void {
  if (!quote || typeof quote !== "object") throw new Refusal("QUOTE_INVALID", { reason: "missing" });
  if (quote.direction !== direction) throw new Refusal("DIRECTION_INVALID", { direction: String(direction) });
  if (typeof quote.pool !== "string" || typeof quote.codeHash !== "string") {
    throw new Refusal("QUOTE_INVALID", { reason: "identity" });
  }
  if (quote.token0 !== TOKEN0 || quote.token1 !== TOKEN1) {
    if (quote.token0 === TOKEN1 && quote.token1 === TOKEN0) {
      throw new Refusal("TOKEN_ORDER_MISMATCH", { token0: String(quote.token0), token1: String(quote.token1) });
    }
    throw new Refusal("TOKEN_MISMATCH", { token0: String(quote.token0), token1: String(quote.token1) });
  }
  if (quote.decimals0 !== DECIMALS[0] || quote.decimals1 !== DECIMALS[1]) {
    throw new Refusal("TOKEN_DECIMALS_MISMATCH", { decimals0: String(quote.decimals0), decimals1: String(quote.decimals1) });
  }
  if (quote.feeBps !== FEE_BPS) throw new Refusal("POOL_MISMATCH", { reason: "fee", actual: String(quote.feeBps) });
  if (quote.tickSpacing !== TICK_SPACING) throw new Refusal("POOL_MISMATCH", { reason: "tick_spacing", actual: String(quote.tickSpacing) });
  if (typeof quote.ledger !== "number" || !Number.isInteger(quote.ledger) || quote.ledger <= 0) {
    throw new Refusal("QUOTE_INVALID", { reason: "ledger" });
  }
  if (typeof quote.closeTime !== "bigint" || quote.closeTime <= 0n) throw new Refusal("QUOTE_INVALID", { reason: "close_time" });
  if (typeof quote.quoteDigest !== "string" || quote.quoteDigest.length === 0) throw new Refusal("QUOTE_INVALID", { reason: "digest" });
}

function checkSide(quote: PoolQuote, direction: Direction): { inIndex: 0 | 1; outIndex: 0 | 1; tokenIn: string; tokenOut: string } {
  const side = direction === "XLM_TO_USDC"
    ? { inIndex: 1 as const, outIndex: 0 as const, tokenIn: TOKEN1, tokenOut: TOKEN0 }
    : { inIndex: 0 as const, outIndex: 1 as const, tokenIn: TOKEN0, tokenOut: TOKEN1 };
  if (quote.inIndex !== side.inIndex || quote.outIndex !== side.outIndex) {
    throw new Refusal("QUOTE_INVALID", { reason: "token_index", inIndex: String(quote.inIndex), outIndex: String(quote.outIndex) });
  }
  if (quote.tokenIn !== side.tokenIn || quote.tokenOut !== side.tokenOut) {
    throw new Refusal("TOKEN_MISMATCH", { tokenIn: String(quote.tokenIn), tokenOut: String(quote.tokenOut) });
  }
  return side;
}

function checkPoolDepth(quote: PoolQuote, direction: Direction): void {
  if (quote.pool !== AQUARIUS_POOL) throw new Refusal("POOL_MISMATCH", { reason: "address", actual: String(quote.pool) });
  if (quote.codeHash !== CONCENTRATED_RELEASE_HASH) {
    throw new Refusal("CODE_MISMATCH", { reason: "release_hash", actual: String(quote.codeHash) });
  }
  const reserveIn = direction === "XLM_TO_USDC" ? quote.reserve1 : quote.reserve0;
  const reserveOut = direction === "XLM_TO_USDC" ? quote.reserve0 : quote.reserve1;
  if (typeof quote.reserve0 !== "bigint" || typeof quote.reserve1 !== "bigint" || quote.reserve0 < 0n || quote.reserve1 < 0n) {
    throw new Refusal("QUOTE_INVALID", { reason: "reserves" });
  }
  if (typeof quote.activeLiquidity !== "bigint" || quote.activeLiquidity < 0n) {
    throw new Refusal("QUOTE_INVALID", { reason: "liquidity" });
  }
  if (quote.reserveIn !== reserveIn || quote.reserveOut !== reserveOut) {
    throw new Refusal("QUOTE_INVALID", { reason: "reserve_side" });
  }
  if (quote.reserve0 < MIN_POOL_RESERVE_ATOMS || quote.reserve1 < MIN_POOL_RESERVE_ATOMS) {
    throw new Refusal("THIN_POOL", { reason: "reserve_floor", reserve0: quote.reserve0.toString(), reserve1: quote.reserve1.toString() });
  }
  if (quote.activeLiquidity === 0n) throw new Refusal("THIN_POOL", { reason: "no_active_liquidity" });
  if (quote.amountOut === 0n) throw new Refusal("THIN_POOL", { reason: "zero_output" });
  if (quote.amountIn * BPS > reserveIn * MAX_POOL_INPUT_SHARE_BPS) {
    throw new Refusal("THIN_POOL", { reason: "input_share", amountIn: quote.amountIn.toString(), reserveIn: reserveIn.toString() });
  }
  if (quote.amountOut * BPS > reserveOut * MAX_POOL_OUTPUT_SHARE_BPS) {
    throw new Refusal("THIN_POOL", { reason: "output_share", amountOut: quote.amountOut.toString(), reserveOut: reserveOut.toString() });
  }
}

/**
 * Turns one verified pool quote, two independent price sets and the member's slippage limit into exact terms.
 * Minimum output rounds up and oracle price bounds round towards the member's floor; the upper bound is the
 * largest integer allowed by the upper price limit. Every refusal throws before anything can be signed.
 */
export function buildSwapTerms(input: BuildTermsInput): SwapTerms {
  if (!input || typeof input !== "object") throw new Refusal("QUOTE_INVALID", { reason: "input" });
  const { quote, prices, slippageBps, now } = input;
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_TERM_TTL_SECONDS;
  if (typeof now !== "bigint" || now <= 0n) throw new Refusal("CLOCK_INVALID");
  if (typeof ttlSeconds !== "bigint" || ttlSeconds <= 0n || ttlSeconds > MAX_TERM_TTL_SECONDS) {
    throw new Refusal("EXPIRY_INVALID", { ttlSeconds: String(ttlSeconds) });
  }
  if (!quote || typeof quote !== "object") throw new Refusal("QUOTE_INVALID", { reason: "missing" });
  const direction = quote.direction;
  if (direction !== "XLM_TO_USDC" && direction !== "USDC_TO_XLM") {
    throw new Refusal("DIRECTION_INVALID", { direction: String(direction) });
  }
  checkQuoteShape(quote, direction);
  const side = checkSide(quote, direction);

  const exactInput = checkedAmount(quote.amountIn, "amountIn");
  const quotedOutput = checkedAmount(quote.amountOut, "amountOut");
  if (quote.closeTime > now + MAX_QUOTE_AGE_SECONDS) throw new Refusal("QUOTE_FROM_FUTURE", { closeTime: quote.closeTime.toString(), now: now.toString() });
  const baseTime = quote.closeTime > now ? quote.closeTime : now;
  if (baseTime - quote.closeTime > MAX_QUOTE_AGE_SECONDS) {
    throw new Refusal("STALE_QUOTE", { age: (baseTime - quote.closeTime).toString() });
  }
  const expiry = baseTime + ttlSeconds;
  if (expiry > U64_MAX) throw new Refusal("EXPIRY_INVALID", { reason: "u64_overflow" });

  const slippage = checkSlippage(slippageBps);
  checkPoolDepth(quote, direction);
  const { reflectorRate, chainlinkRate, lower, upper } = resolveOracleRate(prices, direction, now, quote.closeTime);

  // The quote's execution price must lie inside the two-sided oracle corridor.
  if (quotedOutput * lower.den < exactInput * lower.num) {
    throw new Refusal("QUOTE_TOO_LOW", { quoteDigest: quote.quoteDigest });
  }
  if (quotedOutput * upper.den > exactInput * upper.num) {
    throw new Refusal("QUOTE_TOO_HIGH", { quoteDigest: quote.quoteDigest });
  }
  const floorFromBounds = ceilDiv(exactInput * lower.num, lower.den);
  const capFromBounds = (exactInput * upper.num) / upper.den;
  const slipFloor = ceilDiv(quotedOutput * (BPS - BigInt(slippage)), BPS);
  const minOutput = checkI128(slipFloor > floorFromBounds ? slipFloor : floorFromBounds);
  const maxOutput = checkI128(capFromBounds);
  if (minOutput === 0n) throw new Refusal("ZERO_AMOUNT", { field: "minOutput" });
  if (maxOutput < minOutput) throw new Refusal("QUOTE_INVALID", { reason: "empty_output_bounds" });

  return Object.freeze({
    version: 1 as const,
    kind: "SWAP" as const,
    visible: true as const,
    pool: AQUARIUS_POOL,
    codeHash: CONCENTRATED_RELEASE_HASH,
    direction,
    tokenIn: side.tokenIn,
    tokenOut: side.tokenOut,
    inIndex: side.inIndex,
    outIndex: side.outIndex,
    exactInput,
    minOutput,
    maxOutput,
    priceBounds: Object.freeze({ lower, upper }),
    reflectorRate,
    chainlinkRate,
    quotedOutput,
    quoteDigest: quote.quoteDigest,
    quotedLedger: quote.ledger,
    slippageBps: slippage,
    createdAt: baseTime,
    expiry,
    maxFeedDivergenceBps: Number(MAX_FEED_DEVIATION_BPS),
    maxPriceDeviationBps: Number(MAX_PRICE_DEVIATION_BPS),
  });
}

/**
 * Checks a settled swap against the signed terms. Throws a typed Refusal on any mismatch; never clamps.
 */
export function verifyFinishedSwap(terms: SwapTerms, finished: FinishedSwap): void {
  if (!terms || typeof terms !== "object" || terms.kind !== "SWAP") throw new Refusal("TERMS_INVALID");
  if (!finished || typeof finished !== "object") throw new Refusal("FINISHED_SWAP_INVALID");
  if (finished.pool !== terms.pool) throw new Refusal("SWAP_ROUTE_MISMATCH", { field: "pool" });
  if (finished.codeHash !== terms.codeHash) throw new Refusal("SWAP_ROUTE_MISMATCH", { field: "codeHash" });
  if (finished.direction !== terms.direction) throw new Refusal("SWAP_ROUTE_MISMATCH", { field: "direction" });
  if (finished.tokenIn !== terms.tokenIn || finished.tokenOut !== terms.tokenOut) {
    throw new Refusal("SWAP_ROUTE_MISMATCH", { field: "tokens" });
  }
  if (finished.inIndex !== terms.inIndex || finished.outIndex !== terms.outIndex) {
    throw new Refusal("SWAP_ROUTE_MISMATCH", { field: "indices" });
  }
  if (typeof finished.inputAmount !== "bigint" || finished.inputAmount < 0n) throw new Refusal("FINISHED_SWAP_INVALID", { field: "inputAmount" });
  if (typeof finished.outputAmount !== "bigint" || finished.outputAmount < 0n) throw new Refusal("FINISHED_SWAP_INVALID", { field: "outputAmount" });
  if (typeof finished.closeTime !== "bigint" || finished.closeTime <= 0n) throw new Refusal("FINISHED_SWAP_INVALID", { field: "closeTime" });
  if (finished.inputAmount !== terms.exactInput) {
    throw new Refusal("SWAP_INPUT_MISMATCH", { expected: terms.exactInput.toString(), actual: finished.inputAmount.toString() });
  }
  if (finished.closeTime > terms.expiry) {
    throw new Refusal("SWAP_EXPIRED", { expiry: terms.expiry.toString(), closeTime: finished.closeTime.toString() });
  }
  if (finished.outputAmount < terms.minOutput) {
    throw new Refusal("SWAP_OUTPUT_BELOW_MIN", { minOutput: terms.minOutput.toString(), actual: finished.outputAmount.toString() });
  }
  if (finished.outputAmount > terms.maxOutput) {
    throw new Refusal("SWAP_OUTPUT_ABOVE_MAX", { maxOutput: terms.maxOutput.toString(), actual: finished.outputAmount.toString() });
  }
  if (finished.outputAmount * terms.exactInput === 0n) throw new Refusal("FINISHED_SWAP_INVALID", { field: "amounts" });
  if (finished.outputAmount * terms.priceBounds.lower.den < terms.exactInput * terms.priceBounds.lower.num) {
    throw new Refusal("SWAP_PRICE_OUT_OF_BOUNDS", { bound: "lower" });
  }
  if (finished.outputAmount * terms.priceBounds.upper.den > terms.exactInput * terms.priceBounds.upper.num) {
    throw new Refusal("SWAP_PRICE_OUT_OF_BOUNDS", { bound: "upper" });
  }
}

export function finishedSwapMatches(terms: SwapTerms, finished: FinishedSwap): boolean {
  try {
    verifyFinishedSwap(terms, finished);
    return true;
  } catch {
    return false;
  }
}

/** JSON-safe, field-ordered view of the exact terms for signing or hashing. Bigints become decimal strings. */
export function swapTermsWire(terms: SwapTerms): Record<string, unknown> {
  return {
    version: terms.version,
    kind: terms.kind,
    visible: terms.visible,
    pool: terms.pool,
    codeHash: terms.codeHash,
    direction: terms.direction,
    tokenIn: terms.tokenIn,
    tokenOut: terms.tokenOut,
    inIndex: terms.inIndex,
    outIndex: terms.outIndex,
    exactInput: terms.exactInput.toString(),
    minOutput: terms.minOutput.toString(),
    maxOutput: terms.maxOutput.toString(),
    priceBounds: {
      lower: { num: terms.priceBounds.lower.num.toString(), den: terms.priceBounds.lower.den.toString() },
      upper: { num: terms.priceBounds.upper.num.toString(), den: terms.priceBounds.upper.den.toString() },
    },
    reflectorRate: { num: terms.reflectorRate.num.toString(), den: terms.reflectorRate.den.toString() },
    chainlinkRate: { num: terms.chainlinkRate.num.toString(), den: terms.chainlinkRate.den.toString() },
    quotedOutput: terms.quotedOutput.toString(),
    quoteDigest: terms.quoteDigest,
    quotedLedger: terms.quotedLedger,
    slippageBps: terms.slippageBps,
    createdAt: terms.createdAt.toString(),
    expiry: terms.expiry.toString(),
    maxFeedDivergenceBps: terms.maxFeedDivergenceBps,
    maxPriceDeviationBps: terms.maxPriceDeviationBps,
  };
}

export function serializeSwapTerms(terms: SwapTerms): string {
  return JSON.stringify(swapTermsWire(terms));
}
