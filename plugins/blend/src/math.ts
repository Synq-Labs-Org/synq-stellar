/**
 * Exact integer mirror of the pool's arithmetic (blend-contracts-v2 @ 0bf9b74: pool/reserve.rs, pool/interest.rs,
 * pool/health_factor.rs). Every conversion rounds the way the pool does, which is against the position holder.
 */
import { Refusal, mulDivFloor } from "@sync-stellar/domain";

export const SCALAR_7 = 10_000_000n;
export const SCALAR_12 = 1_000_000_000_000n;
export const WAD = 10n ** 18n;
export const YEAR_SECS = 31_536_000n;
const BPS = 10_000n;

/** Underlying token units, bTokens (supply shares) and dTokens (debt shares) are never interchangeable. */
export type Atoms = bigint;
export type BTokens = bigint & { readonly __unit: "bToken" };
export type DTokens = bigint & { readonly __unit: "dToken" };
export const bTokens = (n: bigint): BTokens => n as BTokens;
export const dTokens = (n: bigint): DTokens => n as DTokens;

export function mulDivCeil(a: bigint, b: bigint, d: bigint): bigint {
  if (a < 0n || b < 0n || d <= 0n) throw new Refusal("AMOUNT_OUT_OF_RANGE");
  return mulDivFloor(a, b, d) + ((a * b) % d === 0n ? 0n : 1n);
}

export const bTokensMinted = (amount: Atoms, bRate: bigint): BTokens => bTokens(mulDivFloor(amount, SCALAR_12, bRate));
export const bTokensBurned = (amount: Atoms, bRate: bigint): BTokens => bTokens(mulDivCeil(amount, SCALAR_12, bRate));
export const supplyValue = (b: BTokens, bRate: bigint): Atoms => mulDivFloor(b, bRate, SCALAR_12);
export const dTokensMinted = (amount: Atoms, dRate: bigint): DTokens => dTokens(mulDivCeil(amount, SCALAR_12, dRate));
export const dTokensBurned = (amount: Atoms, dRate: bigint): DTokens => dTokens(mulDivFloor(amount, SCALAR_12, dRate));
export const debtValue = (d: DTokens, dRate: bigint): Atoms => mulDivCeil(d, dRate, SCALAR_12);

/** 7 decimals, rounded up and capped at 100%. */
export function utilisation(owed: Atoms, supplied: Atoms): bigint {
  if (owed === 0n) return 0n;
  return owed >= supplied ? SCALAR_7 : mulDivCeil(owed, SCALAR_7, supplied);
}

export interface Liquidity {
  readonly bSupply: BTokens;
  readonly dSupply: DTokens;
  readonly bRate: bigint;
  readonly dRate: bigint;
  /** The pool's token balance. */
  readonly cash: Atoms;
}

/**
 * The largest withdrawal the pool accepts now: utilisation after it must stay below 100% at 7 decimals (error 1207),
 * and the pool must hold the cash. `supplied - owed - 1` would overstate this by about supplied/1e7.
 */
export function availableLiquidity(r: Liquidity): Atoms {
  const supplied = supplyValue(r.bSupply, r.bRate);
  const owed = debtValue(r.dSupply, r.dRate);
  let free = supplied;
  if (owed > 0n) {
    const mustRemain = mulDivCeil(owed, SCALAR_7, SCALAR_7 - 1n);
    const bKept = mulDivCeil(mustRemain, SCALAR_12, r.bRate);
    free = bKept >= r.bSupply ? 0n : supplyValue(bTokens(r.bSupply - bKept), r.bRate);
  }
  return free < r.cash ? free : r.cash;
}

export interface RateCurve {
  /** All 7 decimals. */
  readonly targetUtil: bigint;
  readonly rBase: bigint;
  readonly rOne: bigint;
  readonly rTwo: bigint;
  readonly rThree: bigint;
  readonly irMod: bigint;
}

const UTIL_95 = 9_500_000n;

/** The pool's simple annual borrow rate at `util`, 7 decimals. */
export function borrowRate7(c: RateCurve, util: bigint): bigint {
  const mul = (a: bigint, b: bigint) => mulDivCeil(a, b, SCALAR_7);
  const div = (a: bigint, b: bigint) => mulDivCeil(a, SCALAR_7, b);
  if (util <= c.targetUtil) return mul(mul(div(util, c.targetUtil), c.rOne) + c.rBase, c.irMod);
  if (util <= UTIL_95) {
    return mul(mul(div(util - c.targetUtil, UTIL_95 - c.targetUtil), c.rTwo) + c.rOne + c.rBase, c.irMod);
  }
  return mul(div(util - UTIL_95, SCALAR_7 - UTIL_95), c.rThree) + mul(c.irMod, c.rTwo + c.rOne + c.rBase);
}

/** Field-compatible with the APR quote of the intelligence package. */
export interface AprQuote {
  readonly type: "APR";
  /** Annual rate as a fraction scaled by 1e18. */
  readonly rateWad: bigint;
  readonly basisSecs: bigint;
  readonly compounding: { readonly mode: "SIMPLE" } | { readonly mode: "PERIODIC"; readonly periodSecs: bigint };
}

/** Assumed ledger close time: the most often the pool can compound. */
export const LEDGER_SECS = 5n;

/**
 * Rates at the current utilisation; BLND emissions are not included. The pool compounds only when somebody touches it,
 * at most once per ledger, so supply is quoted as simple (least) and borrow as per-ledger (most).
 */
export function rateQuotes(r: Liquidity & RateCurve, backstopTakeRate: bigint): { supply: AprQuote; borrow: AprQuote } {
  const supplied = supplyValue(r.bSupply, r.bRate);
  const owed = debtValue(r.dSupply, r.dRate);
  const borrowWad = borrowRate7(r, utilisation(owed, supplied)) * (WAD / SCALAR_7);
  const lent = owed > supplied ? supplied : owed;
  const supplyWad = supplied === 0n ? 0n : (borrowWad * lent * (SCALAR_7 - backstopTakeRate)) / (supplied * SCALAR_7);
  return {
    supply: { type: "APR", rateWad: supplyWad, basisSecs: YEAR_SECS, compounding: { mode: "SIMPLE" } },
    borrow: { type: "APR", rateWad: borrowWad, basisSecs: YEAR_SECS, compounding: { mode: "PERIODIC", periodSecs: LEDGER_SECS } },
  };
}

/** Upper bound on what `value` accrues over `secs` at `aprWad`, plus 2 atoms of rounding. */
export const accrualMargin = (value: Atoms, aprWad: bigint, secs: bigint): Atoms =>
  mulDivCeil(value * aprWad, secs, WAD * YEAR_SECS) + 2n;

/** 100k^5: the pool's minimum for blnd^4 * usdc, both in whole tokens. */
const BACKSTOP_MINIMUM_PRODUCT = 10n ** 25n;

/**
 * The pool's own backstop minimum (calc_pool_backstop_threshold in pool/src/pool/status.rs, the same test as
 * is_pool_above_threshold in backstop/src/backstop/pool.rs). The pool applies it when its status is updated, not on
 * each supply, so a stored status of active does not prove the backstop still holds it. Balances are 7 decimals.
 */
export function backstopMeetsMinimum(blnd: Atoms, usdc: Atoms): boolean {
  return (blnd / SCALAR_7) ** 4n * (usdc / SCALAR_7) >= BACKSTOP_MINIMUM_PRODUCT;
}

export interface HealthLeg {
  readonly collateral: BTokens;
  readonly debt: DTokens;
  readonly bRate: bigint;
  readonly dRate: bigint;
  readonly cFactor: bigint;
  readonly lFactor: bigint;
  /** Oracle price per whole token, at the oracle's decimals. */
  readonly price: bigint;
  readonly decimals: number;
}

export interface Health {
  /** Effective values in the oracle's base unit. */
  readonly collateralBase: bigint;
  readonly liabilityBase: bigint;
  /** Effective collateral over effective liabilities, rounded down. null when nothing is owed. */
  readonly bps: bigint | null;
}

export function health(legs: readonly HealthLeg[]): Health {
  let collateralBase = 0n;
  let liabilityBase = 0n;
  for (const leg of legs) {
    const scalar = 10n ** BigInt(leg.decimals);
    if (leg.collateral > 0n) {
      const effective = mulDivFloor(supplyValue(leg.collateral, leg.bRate), leg.cFactor, SCALAR_7);
      collateralBase += mulDivFloor(leg.price, effective, scalar);
    }
    if (leg.debt > 0n) {
      const effective = mulDivCeil(debtValue(leg.debt, leg.dRate), SCALAR_7, leg.lFactor);
      liabilityBase += mulDivCeil(leg.price, effective, scalar);
    }
  }
  if (liabilityBase === 0n) {
    if (legs.some((l) => l.debt > 0n)) throw new Refusal("UNPRICED_POSITION");
    return { collateralBase, liabilityBase, bps: null };
  }
  return { collateralBase, liabilityBase, bps: mulDivFloor(collateralBase, BPS, liabilityBase) };
}
