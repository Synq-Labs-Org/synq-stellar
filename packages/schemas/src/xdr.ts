/**
 * Browser-safe XDR of the two structs a member signs, so the web client can rebuild them from what it shows and compare
 * with what it is asked to sign. A `#[contracttype]` struct is a map with symbol keys in field name order.
 */
import type { MandateParamsDto } from "./dto.ts";

const join = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const u32Bytes = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
};
const wide = (value: bigint, bytes: number): Uint8Array => {
  const out = new Uint8Array(bytes);
  for (let i = bytes - 1, v = BigInt.asUintN(bytes * 8, value); i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
};
const padded = (data: Uint8Array): Uint8Array => join([u32Bytes(data.length), data, new Uint8Array((4 - (data.length % 4)) % 4)]);
const fromHex = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

/** The 32 bytes inside a G or C strkey. The checksum is not rechecked: a wrong key simply fails the comparison. */
function keyOf(address: string): Uint8Array {
  const out: number[] = [];
  let bits = 0, held = 0;
  for (const char of address) {
    held = ((held << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char)) & 0xfffff;
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((held >> bits) & 0xff); }
  }
  return Uint8Array.from(out.slice(1, 33));
}

export const xdrValue = {
  void: () => u32Bytes(1),
  u32: (v: number) => join([u32Bytes(3), u32Bytes(v)]),
  u64: (v: bigint) => join([u32Bytes(5), wide(v, 8)]),
  i128: (v: bigint) => join([u32Bytes(10), wide(v, 16)]),
  bytes: (hex: string) => join([u32Bytes(13), padded(fromHex(hex))]),
  symbol: (name: string) => join([u32Bytes(15), padded(new TextEncoder().encode(name))]),
  vec: (items: readonly Uint8Array[]) => join([u32Bytes(16), u32Bytes(1), u32Bytes(items.length), ...items]),
  struct: (fields: Record<string, Uint8Array>) => join([u32Bytes(17), u32Bytes(1), u32Bytes(Object.keys(fields).length),
    ...Object.keys(fields).sort().flatMap((name) => [xdrValue.symbol(name), fields[name]!])]),
  address: (a: string) => join(a.startsWith("C") ? [u32Bytes(18), u32Bytes(1), keyOf(a)] : [u32Bytes(18), u32Bytes(0), u32Bytes(0), keyOf(a)]),
};

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const v = xdrValue;

/** `redeem_in_kind`'s two lists: the least of each token, and the tokens given up. */
export const receiptsXdr = (receipts: readonly { readonly receipt: string; readonly minAtoms: string }[]): string =>
  toBase64(v.vec(receipts.map((r) => v.struct({ receipt: v.address(r.receipt), amount: v.i128(BigInt(r.minAtoms)) }))));
export const addressListXdr = (addresses: readonly string[]): string => toBase64(v.vec(addresses.map(v.address)));

export function mandateParamsXdr(p: MandateParamsDto): string {
  return toBase64(v.struct({
    version: v.u32(p.version), group_id: v.bytes(p.groupId), network_id: v.bytes(p.networkId), vault: v.address(p.vault),
    authority: v.address(p.authority), asset: v.address(p.asset), members: v.vec(p.members.map(v.address)),
    pools: v.vec(p.pools.map((x) => v.struct({ pool: v.address(x.pool), wasm_hash: v.bytes(x.wasmHash), max_exposure_bps: v.u32(x.maxExposureBps) }))),
    debt: p.debt === null ? v.void() : v.struct({ asset: v.address(p.debt.asset), max_debt: v.i128(BigInt(p.debt.maxDebt)), min_health_bps: v.u32(p.debt.minHealthBps) }),
    min_liquid_bps: v.u32(p.minLiquidBps), max_action: v.i128(BigInt(p.maxAction)), max_period_spend: v.i128(BigInt(p.maxPeriodSpend)),
    period_secs: v.u64(BigInt(p.periodSecs)), agent_budget: v.i128(BigInt(p.agentBudget)), agent: v.address(p.agent),
    agent_expires_at: v.u64(BigInt(p.agentExpiresAt)), oracle_max_age: v.u64(BigInt(p.oracleMaxAge)), oracle_max_dev_bps: v.u32(p.oracleMaxDevBps),
    approval_deadline: v.u64(BigInt(p.approvalDeadline)), expires_at: v.u64(BigInt(p.expiresAt)), terms_hash: v.bytes(p.termsHash),
  }));
}

export interface VaultIntentFields {
  readonly id: string; readonly member: string; readonly receiver: string; readonly maxAmount: string; readonly minShares: string;
  readonly mandateHash: string; readonly expiresAt: string;
}
export function vaultIntentXdr(i: VaultIntentFields): string {
  return toBase64(v.struct({
    id: v.bytes(i.id), member: v.address(i.member), receiver: v.address(i.receiver), max_amount: v.i128(BigInt(i.maxAmount)),
    min_shares: v.i128(BigInt(i.minShares)), mandate_hash: v.bytes(i.mandateHash), expires_at: v.u64(BigInt(i.expiresAt)),
  }));
}
