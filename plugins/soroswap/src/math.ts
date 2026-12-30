/** The venue's arithmetic (contracts/venue-soroswap), in bigint. The contract remains authoritative. */
import { Refusal, checkI128 } from "@sync-stellar/domain";

export const BPS = 10_000n;

export const mulDivFloor = (a: bigint, b: bigint, d: bigint): bigint => {
  if (a < 0n || b < 0n || d <= 0n) throw new Refusal("AMOUNT_OUT_OF_RANGE");
  return checkI128((a * b) / d);
};
export const mulDivCeil = (a: bigint, b: bigint, d: bigint): bigint => mulDivFloor(1n, a * b + d - 1n, d);

/** `base atoms = receipt atoms * num / den`. Both assets here have 7 decimals. */
export interface Rate {
  readonly num: bigint;
  readonly den: bigint;
}

export const lowerRate = (a: Rate, b: Rate): Rate => (a.num * b.den <= b.num * a.den ? a : b);

export function checkDivergence(a: Rate, b: Rate, maxBps: bigint): void {
  const left = a.num * b.den;
  const right = b.num * a.den;
  const [low, high] = left <= right ? [left, right] : [right, left];
  if ((high - low) * BPS > low * maxBps) throw new Refusal("ORACLE_DIVERGENCE");
}

/** Conservative base value, rounded down. */
export const valueOf = (receiptAtoms: bigint, rate: Rate): bigint => mulDivFloor(receiptAtoms, rate.num, rate.den);

/** The venue's floor when spending `baseAtoms`: receipt atoms. */
export const enterFloor = (baseAtoms: bigint, rate: Rate, slippageBps: bigint): bigint =>
  mulDivCeil(mulDivCeil(baseAtoms, BPS - slippageBps, BPS), rate.den, rate.num);

/** The venue's floor when selling `receiptAtoms`: base atoms. */
export const exitFloor = (receiptAtoms: bigint, rate: Rate, slippageBps: bigint): bigint =>
  mulDivCeil(valueOf(receiptAtoms, rate), BPS - slippageBps, BPS);

/** Constant product with the pinned pair's 0.3 % fee. */
export function ammOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  const less = amountIn - mulDivCeil(amountIn, 3n, 1000n);
  if (less <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  return mulDivFloor(less, reserveOut, reserveIn + less);
}
