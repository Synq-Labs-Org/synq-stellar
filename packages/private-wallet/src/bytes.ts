import { Refusal } from "@sync-stellar/domain";

/** 32 bytes as 64 lower-case hex characters, most significant byte first. */
export type Hex32 = string;

export const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function fromHex(hex: string, length: number): Uint8Array {
  if (hex.length !== length * 2 || !/^[0-9a-f]*$/.test(hex)) throw new Refusal("BAD_HEX", { length: String(length) });
  return Uint8Array.from({ length }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

export const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

export const randomBytes = (length: number): Uint8Array => crypto.getRandomValues(new Uint8Array(length));

/** The BLS12-381 scalar field size; every hash input and note random number is below it. */
export const FIELD = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;

export const U64_MAX = (1n << 64n) - 1n;

export function hex32(value: bigint): Hex32 {
  if (value < 0n || value >= 1n << 256n) throw new Refusal("OUT_OF_RANGE");
  return value.toString(16).padStart(64, "0");
}

export const isField = (hex: string): boolean => /^[0-9a-f]{64}$/.test(hex) && BigInt(`0x${hex}`) < FIELD;

/** Reads the bytes as a little-endian number and reduces it into the field. */
export function reduce(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!);
  return value % FIELD;
}
