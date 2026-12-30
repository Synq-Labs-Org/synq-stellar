/**
 * Strict helpers for decoding Soroban `ScVal` bytes. The SDK's high-level `ScVal` objects are inspected directly so a
 * struct is accepted only with exactly the expected symbol keys in sorted order, and every byte string must round-trip
 * to the exact input hex. Internal to the mandate package.
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";

export const U32_MAX = 0xffffffff;
export const U64_MAX = (1n << 64n) - 1n;

export interface ScValNode {
  readonly type: string;
  readonly map?: readonly { readonly key: ScValNode; readonly val: ScValNode }[];
  readonly vec?: readonly ScValNode[];
  readonly sym?: unknown;
  readonly b?: boolean;
  readonly u32?: number;
  readonly u64?: bigint | string | number;
  readonly i128?: { readonly hi?: bigint | string | number; readonly lo?: bigint | string | number };
  readonly bytes?: { readonly value?: Uint8Array };
}

/** Decodes exactly one XDR value: lowercase even-length hex, no trailing bytes, canonical re-encoding. */
export function parseExactScVal(hex: string, code: string): { node: ScValNode; bytes: Buffer } {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) {
    throw new Refusal(code, { reason: "hex" });
  }
  let decoded: unknown;
  try {
    decoded = xdr.ScVal.fromXDR(hex, "hex");
  } catch {
    throw new Refusal(code, { reason: "xdr" });
  }
  let reencoded: string;
  try {
    reencoded = (decoded as { toXDR(format: "hex"): string }).toXDR("hex");
  } catch {
    throw new Refusal(code, { reason: "xdr" });
  }
  if (reencoded !== hex) throw new Refusal(code, { reason: "noncanonical" });
  return { node: decoded as ScValNode, bytes: Buffer.from(hex, "hex") };
}

function fail(code: string, field: string, reason: string): never {
  throw new Refusal(code, { field, reason });
}

export function expectType(node: ScValNode | undefined, type: string, code: string, field: string): ScValNode {
  if (!node || node.type !== type) fail(code, field, `expected ${type}`);
  return node;
}

/**
 * A `#[contracttype]` struct is an ScMap with symbol keys sorted by byte order. Accept only exactly `keys` (which
 * must already be sorted) in that order: rejects extra, missing, duplicate, renamed or reordered keys.
 */
export function decodeStruct(node: ScValNode | undefined, keys: readonly string[], code: string, field: string): Map<string, ScValNode> {
  if (!node || node.type !== "scvMap" || !Array.isArray(node.map)) fail(code, field, "expected map");
  if (node.map.length !== keys.length) fail(code, field, "wrong field count");
  const out = new Map<string, ScValNode>();
  for (let i = 0; i < keys.length; i++) {
    const entry = node.map[i];
    if (!entry || !entry.key || entry.key.type !== "scvSymbol" || !entry.val) fail(code, field, "entry");
    let key: string;
    try {
      key = String(entry.key.sym);
    } catch {
      fail(code, field, "symbol");
    }
    if (key !== keys[i]) fail(code, `${field}.${key}`, "key order or name");
    out.set(key, entry.val);
  }
  return out;
}

export function decodeVec(node: ScValNode | undefined, code: string, field: string): readonly ScValNode[] {
  const vec = expectType(node, "scvVec", code, field);
  if (!Array.isArray(vec.vec)) fail(code, field, "expected vec");
  return vec.vec;
}

export function decodeAddress(node: ScValNode | undefined, code: string, field: string): string {
  const value = expectType(node, "scvAddress", code, field);
  try {
    return Address.fromScVal(value as unknown as xdr.ScVal).toString();
  } catch {
    fail(code, field, "address");
  }
}

export function decodeBytes32(node: ScValNode | undefined, code: string, field: string): string {
  const value = expectType(node, "scvBytes", code, field);
  const raw = value.bytes?.value;
  if (!(raw instanceof Uint8Array) || raw.length !== 32) fail(code, field, "bytes32");
  return Buffer.from(raw).toString("hex");
}

export function decodeU32(node: ScValNode | undefined, code: string, field: string): number {
  const value = expectType(node, "scvU32", code, field);
  if (typeof value.u32 !== "number" || !Number.isInteger(value.u32) || value.u32 < 0 || value.u32 > U32_MAX) {
    fail(code, field, "u32");
  }
  return value.u32;
}

export function decodeU64(node: ScValNode | undefined, code: string, field: string): bigint {
  const value = expectType(node, "scvU64", code, field);
  const raw = value.u64;
  if (typeof raw !== "bigint" && typeof raw !== "number" && typeof raw !== "string") fail(code, field, "u64");
  let parsed: bigint;
  try {
    parsed = BigInt(raw);
  } catch {
    fail(code, field, "u64");
  }
  if (parsed < 0n || parsed > U64_MAX) fail(code, field, "u64");
  return parsed;
}

export function decodeI128(node: ScValNode | undefined, code: string, field: string): bigint {
  const value = expectType(node, "scvI128", code, field);
  if (!value.i128) fail(code, field, "i128");
  let hi: bigint;
  let lo: bigint;
  try {
    hi = BigInt(value.i128.hi as bigint | string | number);
    lo = BigInt(value.i128.lo as bigint | string | number);
  } catch {
    fail(code, field, "i128");
  }
  const parsed = hi * (1n << 64n) + lo;
  if (parsed < 0n || parsed > (1n << 127n) - 1n) fail(code, field, "i128 range");
  return parsed;
}

export function decodeBool(node: ScValNode | undefined, code: string, field: string): boolean {
  const value = expectType(node, "scvBool", code, field);
  if (typeof value.b !== "boolean") fail(code, field, "bool");
  return value.b;
}

export function sortedKeys(fields: Record<string, unknown>): readonly string[] {
  return Object.keys(fields).sort();
}
