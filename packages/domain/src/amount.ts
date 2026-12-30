import { Refusal } from "./refusal.ts";

export const I128_MAX = (1n << 127n) - 1n;
export const USDC_STELLAR_DECIMALS = 7;
export const USDC_CCTP_DECIMALS = 6;
const CCTP_TO_STELLAR = 10n;

/** Parses a canonical decimal atom string. Rejects signs, leading zeros, fractions and i128 overflow. */
export function parseAtoms(text: string): bigint {
  // The type is checked at run time: a regular expression would coerce the number 5 or 5.0 into "5".
  if (typeof text !== "string" || !/^(0|[1-9][0-9]*)$/.test(text)) throw new Refusal("AMOUNT_NOT_CANONICAL");
  return checkI128(BigInt(text));
}

export function checkI128(value: bigint): bigint {
  if (typeof value !== "bigint") throw new Refusal("AMOUNT_NOT_CANONICAL");
  if (value < 0n || value > I128_MAX) throw new Refusal("AMOUNT_OUT_OF_RANGE");
  return value;
}

export function addAtoms(a: bigint, b: bigint): bigint {
  return checkI128(checkI128(a) + checkI128(b));
}

/** Refuses a result below zero instead of clamping it. */
export function subAtoms(a: bigint, b: bigint): bigint {
  return checkI128(checkI128(a) - checkI128(b));
}

export function mulDivFloor(a: bigint, b: bigint, d: bigint): bigint {
  if (a < 0n || b < 0n || d <= 0n) throw new Refusal("AMOUNT_OUT_OF_RANGE");
  return checkI128((a * b) / d);
}

/** Converts CCTP message units (6 decimals) to Stellar units (7 decimals). */
export function cctpToStellar(atoms: bigint): bigint {
  return checkI128(checkI128(atoms) * CCTP_TO_STELLAR);
}

/** Converts Stellar units to CCTP units; refuses dust instead of rounding it away. */
export function stellarToCctp(atoms: bigint): bigint {
  if (checkI128(atoms) % CCTP_TO_STELLAR !== 0n) throw new Refusal("AMOUNT_HAS_CCTP_DUST");
  return atoms / CCTP_TO_STELLAR;
}

/** Parses a user-entered decimal such as "1.25" exactly; refuses more digits than the asset has. */
export function parseDecimal(text: string, decimals: number): bigint {
  if (typeof text !== "string") throw new Refusal("AMOUNT_NOT_CANONICAL");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) throw new Refusal("AMOUNT_PRECISION_UNSUPPORTED");
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(text);
  if (!match) throw new Refusal("AMOUNT_NOT_CANONICAL");
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) throw new Refusal("AMOUNT_PRECISION_UNSUPPORTED");
  return checkI128(BigInt(match[1] + fraction.padEnd(decimals, "0")));
}

export function formatAtoms(atoms: bigint, decimals: number): string {
  const digits = checkI128(atoms).toString().padStart(decimals + 1, "0");
  if (decimals === 0) return digits;
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return digits.slice(0, -decimals) + (fraction ? `.${fraction}` : "");
}
