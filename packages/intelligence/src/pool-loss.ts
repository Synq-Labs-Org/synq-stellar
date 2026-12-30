/**
 * Loss from price moves in a two-coin constant-product pool (X * Y constant), entered at the market price.
 * Pure BigInt arithmetic, no floating point: "just kept" rounds up, "in the pool" rounds down, so every loss rounds
 * against the person. Always carries the two notes on fees/rewards and the coin falling to nothing.
 */
import { I128_MAX } from "@sync-stellar/domain";

export const LOSS_NO_FEES = "Without fees and rewards: they are not known beforehand." as const;
export const lossToZeroLine = (otherCoin = "XLM", quoteCoin = "USDC"): string =>
  `If ${otherCoin} went to nothing, all of it would be gone, the ${quoteCoin} too.`;

export const LOSS_REASONS = {
  THREE_COINS: "I can't work this one out for a pool with other than two coins.",
  STABLE_POOL: "I can't work this one out for a stable pool.",
  CONCENTRATED_POOL: "It can lose more, and below the range you hold only XLM.",
  OFF_MARKET: "This pool is more than 2% off the market price, so I can't work this one out.",
  MARKET_DISTANCE_UNKNOWN: "I can't tell how far this pool is from the market price.",
  UNKNOWN_COIN: "This pool holds a coin Sync has no record of, so I can't work this one out.",
  BAD_MOVE: "That price move cannot be worked out.",
  BAD_AMOUNT: "That amount cannot be worked out.",
} as const;
export type LossRefusalReason = keyof typeof LOSS_REASONS;

/** New price of the moving coin as `num / den` of today's price. */
export interface PriceMove {
  readonly num: bigint;
  readonly den: bigint;
}

export interface PoolLossInput {
  readonly kind: "CONSTANT_PRODUCT" | "STABLE" | "CONCENTRATED";
  readonly coinCount: number;
  readonly knownCoins: boolean;
  /** How far the pool price is from two market feeds, in hundredths of a percent. Null or over 200 (2%) is refused. */
  readonly offMarketBps: bigint | null;
  /** Atoms of the quote coin (USDC) put in; an equal worth of the other coin (XLM) goes beside it. */
  readonly quoteAtoms: bigint;
  readonly move: PriceMove;
  readonly otherCoin?: string;
  readonly quoteCoin?: string;
}

export interface PoolLossOk {
  readonly ok: true;
  readonly putIn: bigint;
  readonly justKept: bigint;
  readonly inPool: bigint;
  readonly worseThanKeeping: bigint;
  readonly belowStart: bigint;
  readonly noFees: typeof LOSS_NO_FEES;
  readonly toZero: string;
}

export type PoolLossResult =
  | PoolLossOk
  | { readonly ok: false; readonly reason: LossRefusalReason; readonly say: string };

const MAX_OFF_MARKET_BPS = 200n;

/** Whole-number floor square root for any non-negative BigInt (Newton's method). */
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  // Seed strictly above floor(sqrt(n)) using bit length so Newton converges monotonically down.
  const bits = BigInt(n.toString(2).length);
  let x = 1n << ((bits + 1n) >> 1n);
  for (;;) {
    const next = (x + n / x) >> 1n;
    if (next >= x) return x;
    x = next;
  }
}

function ceilDiv(a: bigint, d: bigint): bigint {
  return (a + d - 1n) / d;
}

function refuse(reason: LossRefusalReason): PoolLossResult {
  return { ok: false, reason, say: LOSS_REASONS[reason] };
}

export function poolLoss(input: PoolLossInput): PoolLossResult {
  if (input.coinCount !== 2) return refuse("THREE_COINS");
  if (input.kind === "STABLE") return refuse("STABLE_POOL");
  if (input.kind === "CONCENTRATED") return refuse("CONCENTRATED_POOL");
  if (!input.knownCoins) return refuse("UNKNOWN_COIN");
  if (input.offMarketBps === null || input.offMarketBps === undefined) return refuse("MARKET_DISTANCE_UNKNOWN");
  if (input.offMarketBps > MAX_OFF_MARKET_BPS || input.offMarketBps < -MAX_OFF_MARKET_BPS) {
    return refuse("OFF_MARKET");
  }
  const y = input.quoteAtoms;
  if (typeof y !== "bigint" || y <= 0n || y > I128_MAX) return refuse("BAD_AMOUNT");
  const { num: n, den: d } = input.move;
  if (typeof n !== "bigint" || typeof d !== "bigint" || n < 0n || d <= 0n) return refuse("BAD_MOVE");

  const putIn = 2n * y;
  const justKept = y + ceilDiv(y * n, d);
  const inPool = isqrt((4n * y * y * n) / d);
  const worseThanKeeping = justKept > inPool ? justKept - inPool : 0n;
  const belowStart = putIn > inPool ? putIn - inPool : 0n;

  return {
    ok: true,
    putIn,
    justKept,
    inPool,
    worseThanKeeping,
    belowStart,
    noFees: LOSS_NO_FEES,
    toZero: lossToZeroLine(input.otherCoin ?? "XLM", input.quoteCoin ?? "USDC"),
  };
}

const WORD_MOVES: Readonly<Record<string, { readonly move: PriceMove; readonly label: string }>> = {
  halves: { move: { num: 1n, den: 2n }, label: "halves" },
  half: { move: { num: 1n, den: 2n }, label: "halves" },
  "three quarters": { move: { num: 3n, den: 4n }, label: "three quarters" },
  "three-quarters": { move: { num: 3n, den: 4n }, label: "three quarters" },
  "3/4": { move: { num: 3n, den: 4n }, label: "three quarters" },
  "nine tenths": { move: { num: 9n, den: 10n }, label: "nine tenths" },
  "nine-tenths": { move: { num: 9n, den: 10n }, label: "nine tenths" },
  "9/10": { move: { num: 9n, den: 10n }, label: "nine tenths" },
  "a fifth": { move: { num: 1n, den: 5n }, label: "a fifth" },
  "one fifth": { move: { num: 1n, den: 5n }, label: "a fifth" },
  "1/5": { move: { num: 1n, den: 5n }, label: "a fifth" },
  doubles: { move: { num: 2n, den: 1n }, label: "doubles" },
  double: { move: { num: 2n, den: 1n }, label: "doubles" },
  nothing: { move: { num: 0n, den: 1n }, label: "nothing" },
  zero: { move: { num: 0n, den: 1n }, label: "nothing" },
  "0": { move: { num: 0n, den: 1n }, label: "nothing" },
};

/**
 * Reads a price move in plain words ("halves", "three quarters", "nine tenths", "a fifth", "doubles", "nothing",
 * "20% down", "20% up", "-20%", "+20%"). Refuses ambiguous or impossible moves such as bare "20%" or "-150%".
 */
export function parsePriceMove(words: string):
  | { readonly ok: true; readonly move: PriceMove; readonly label: string }
  | { readonly ok: false; readonly reason: "BAD_MOVE" } {
  const clean = words.trim().toLowerCase().replace(/\s+/g, " ");
  const direct = WORD_MOVES[clean];
  if (direct) return { ok: true, ...direct };

  const parsePercent = (digits: string, frac = ""): { scaled: bigint; den: bigint } | null => {
    if (frac.length > 2) return null;
    const den = 100n * 10n ** BigInt(frac.length);
    const scaled = BigInt(digits + frac);
    return { scaled, den };
  };

  // "-20%" / "+20%"
  const signed = /^([+-])([0-9]+)(?:\.([0-9]+))? ?%$/.exec(clean);
  if (signed) {
    const pct = parsePercent(signed[2]!, signed[3]);
    if (!pct) return { ok: false, reason: "BAD_MOVE" };
    if (signed[1] === "-") {
      if (pct.scaled > pct.den) return { ok: false, reason: "BAD_MOVE" };
      const num = pct.den - pct.scaled;
      return { ok: true, move: { num, den: pct.den }, label: num === 0n ? "nothing" : `${signed[2]}${signed[3] ? `.${signed[3]}` : ""}% down` };
    }
    return { ok: true, move: { num: pct.den + pct.scaled, den: pct.den }, label: `${signed[2]}${signed[3] ? `.${signed[3]}` : ""}% up` };
  }

  // "20% down" / "down 20%" / "20% up" / "up 20%"
  const worded = /^(?:([0-9]+)(?:\.([0-9]+))? ?(?:%|percent) (up|down)|(up|down) ([0-9]+)(?:\.([0-9]+))? ?(?:%|percent))$/.exec(clean);
  if (worded) {
    const digits = worded[1] ?? worded[5]!;
    const frac = worded[2] ?? worded[6];
    const dir = worded[3] ?? worded[4]!;
    const pct = parsePercent(digits, frac);
    if (!pct) return { ok: false, reason: "BAD_MOVE" };
    const shown = `${digits}${frac ? `.${frac}` : ""}%`;
    if (dir === "down") {
      if (pct.scaled > pct.den) return { ok: false, reason: "BAD_MOVE" };
      const num = pct.den - pct.scaled;
      return { ok: true, move: { num, den: pct.den }, label: num === 0n ? "nothing" : `${shown} down` };
    }
    return { ok: true, move: { num: pct.den + pct.scaled, den: pct.den }, label: `${shown} up` };
  }

  return { ok: false, reason: "BAD_MOVE" };
}
