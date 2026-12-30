/** Integer helpers of the two-asset vault model. All amounts are atoms (7 decimals for XLM and for USDC). */
export const BPS = 10_000n;
export const PPM = 1_000_000n;
/** Scale of a Blend-style `b_rate`. */
export const RATE_SCALE = 1_000_000_000_000n;
export const I128_MAX = (1n << 127n) - 1n;

export type Fraction = { readonly num: bigint; readonly den: bigint };

/** A refused operation. `code` is the contract error name of docs/ASSET_VAULT.md. A refusal changes nothing. */
export class Refused extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export function refuse(code: string): never {
  throw new Refused(code);
}

export function floorDiv(a: bigint, b: bigint, d: bigint): bigint {
  if (a < 0n || b < 0n || d <= 0n) refuse("Overflow");
  const q = (a * b) / d;
  if (q > I128_MAX) refuse("Overflow");
  return q;
}

export function ceilDiv(a: bigint, b: bigint, d: bigint): bigint {
  if (a < 0n || b < 0n || d <= 0n) refuse("Overflow");
  const q = (a * b + d - 1n) / d;
  if (q > I128_MAX) refuse("Overflow");
  return q;
}

export const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
