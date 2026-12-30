import { Refusal } from "@sync-stellar/domain";
import { z } from "zod";

/** Rates and returns are fractions scaled by WAD. */
export const WAD = 10n ** 18n;
export const YEAR_SECS = 31_536_000n;

const PRECISION = 10n ** 36n;
const LIMIT = PRECISION * 10n ** 9n;
const BPS = 10_000n;
const rate = z.bigint().min(0n).max(100n * WAD);
const secs = z.bigint().positive().max(100n * YEAR_SECS);
const bps = z.number().int().min(0).max(10_000);

const fees = z.strictObject({
  entryBps: bps,
  exitBps: bps,
  /** Share of organic yield taken by a wrapper or manager. */
  performanceBps: bps,
});
const common = {
  id: z.string().min(1),
  fees: fees.optional(),
  /** Simple annual rate of token incentives, never part of the organic rate. */
  incentiveAprWad: rate.optional(),
};

/** Period, fee and maturity are optional here so that their absence is refused by name. */
export const RateQuoteSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...common, type: z.literal("APR"), rateWad: rate, basisSecs: secs.optional(),
    compounding: z.discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("SIMPLE") }),
      z.strictObject({ mode: z.literal("PERIODIC"), periodSecs: secs }),
    ]).optional(),
  }),
  z.strictObject({ ...common, type: z.literal("APY"), rateWad: rate, basisSecs: secs.optional() }),
  z.strictObject({
    ...common, type: z.literal("FIXED_MATURITY"),
    /** Total implied return from now to maturity, net of price impact; negative when bought above par. */
    returnToMaturityWad: z.bigint().min(-WAD + 1n).max(100n * WAD),
    maturity: z.bigint().positive().optional(),
  }),
]);
export type RateQuote = z.infer<typeof RateQuoteSchema>;

export interface Holding { readonly holdingSecs: bigint; readonly now: bigint }

export interface NetReturn {
  readonly id: string;
  readonly holdingSecs: bigint;
  /** Organic return over the holding period after fees. The only figure used for ranking. */
  readonly netWad: bigint;
  readonly organicGrossWad: bigint;
  /** Reported apart and not included in netWad: future incentives are unobserved. */
  readonly incentiveWad: bigint;
}

const mul = (a: bigint, b: bigint): bigint => {
  const out = (a * b) / PRECISION;
  if (out > LIMIT) throw new Refusal("RATE_OUT_OF_RANGE");
  return out;
};

function pow(base: bigint, exponent: bigint): bigint {
  let result = PRECISION;
  for (let b = base, e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = mul(result, b);
    if (e > 1n) b = mul(b, b);
  }
  return result;
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  for (;;) {
    const next = (x + n / x) >> 1n;
    if (next >= x) return x;
    x = next;
  }
}

/** base^(num/den) for 0 <= num < den, from the binary expansion of the exponent. Rounds down. */
function fractionalPow(base: bigint, num: bigint, den: bigint): bigint {
  let result = PRECISION;
  let root = base;
  let rest = num;
  for (let i = 0; i < 80 && rest > 0n; i++) {
    root = isqrt(root * PRECISION);
    rest <<= 1n;
    if (rest >= den) {
      result = mul(result, root);
      rest -= den;
    }
  }
  return result;
}

/** Gross organic growth factor over `t`, scaled by PRECISION. */
function growth(q: RateQuote, { holdingSecs: t, now }: Holding): { factor: bigint; earningSecs: bigint } {
  const scale = PRECISION / WAD;
  if (q.type === "FIXED_MATURITY") {
    if (q.maturity === undefined) throw new Refusal("RATE_MISSING_MATURITY", { id: q.id });
    if (q.maturity <= now) throw new Refusal("RATE_MATURED", { id: q.id });
    // Before maturity the position is sold at market, so the implied return is not earned.
    if (now + t < q.maturity) throw new Refusal("RATE_HOLDING_BEFORE_MATURITY", { id: q.id });
    return { factor: PRECISION + q.returnToMaturityWad * scale, earningSecs: q.maturity - now };
  }
  if (q.basisSecs === undefined) throw new Refusal("RATE_MISSING_PERIOD", { id: q.id });
  const r = q.rateWad * scale;
  if (q.type === "APY") {
    const base = PRECISION + r;
    return { factor: mul(pow(base, t / q.basisSecs), fractionalPow(base, t % q.basisSecs, q.basisSecs)), earningSecs: t };
  }
  if (q.compounding === undefined) throw new Refusal("RATE_MISSING_PERIOD", { id: q.id });
  if (q.compounding.mode === "SIMPLE") return { factor: PRECISION + (r * t) / q.basisSecs, earningSecs: t };
  const p = q.compounding.periodSecs;
  const full = pow(PRECISION + (r * p) / q.basisSecs, t / p);
  return { factor: mul(full, PRECISION + (r * (t % p)) / q.basisSecs), earningSecs: t };
}

export function netReturn(quote: RateQuote, holding: Holding): NetReturn {
  const parsed = RateQuoteSchema.safeParse(quote);
  if (!parsed.success) throw new Refusal("RATE_INVALID", { field: parsed.error.issues[0]?.path.join(".") ?? "" });
  const q = parsed.data;
  if (holding.holdingSecs <= 0n || holding.holdingSecs > 100n * YEAR_SECS) throw new Refusal("RATE_MISSING_PERIOD", { id: q.id });
  if (!q.fees) throw new Refusal("RATE_MISSING_FEE", { id: q.id });

  const { factor, earningSecs } = growth(q, holding);
  const gain = factor - PRECISION;
  // A performance fee applies to gains only.
  const afterPerformance = gain > 0n ? PRECISION + (gain * (BPS - BigInt(q.fees.performanceBps))) / BPS : factor;
  const net = (afterPerformance * (BPS - BigInt(q.fees.entryBps)) * (BPS - BigInt(q.fees.exitBps))) / (BPS * BPS);
  const scale = PRECISION / WAD;
  return {
    id: q.id,
    holdingSecs: holding.holdingSecs,
    netWad: floorDiv(net - PRECISION, scale),
    organicGrossWad: floorDiv(gain, scale),
    incentiveWad: ((q.incentiveAprWad ?? 0n) * earningSecs) / YEAR_SECS,
  };
}

function floorDiv(a: bigint, b: bigint): bigint {
  const quotient = a / b;
  return a % b !== 0n && a < 0n ? quotient - 1n : quotient;
}

/** Ranks by net organic return over one common holding period. One unusable quote refuses the whole comparison. */
export function compareRates(quotes: readonly RateQuote[], holding: Holding): readonly NetReturn[] {
  return quotes.map((q) => netReturn(q, holding))
    .sort((a, b) => (a.netWad === b.netWad ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.netWad > b.netWad ? -1 : 1));
}
