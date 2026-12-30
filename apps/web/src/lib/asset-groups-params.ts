/**
 * The terms of a group's rules, read from the exact bytes that are hashed and signed (`Params` of the asset mandate,
 * docs/ASSET_VAULT.md section 7.1). Strict: one value, every struct with exactly its fields in order, every field of its
 * own type, the contract's limits held. packages/mandate/vectors/asset-params.json is the reference. Anything else is
 * refused, so what is shown from the result is what is signed.
 */
import { TOKENS } from "./pins.ts";
import { addressBytes } from "./signing.ts";
import type { Mode } from "./asset-groups.ts";

export interface AgentLimits {
  maxAction: bigint; maxPeriodSpend: bigint; agentBudget: bigint; minLiquidBps: number; expenseMaxOp: bigint; expenseMaxPeriod: bigint;
}
export interface PoolRule { pool: string; asset: 0 | 1; wasmHash: string; maxExposureBps: number }
export interface Cap { bps: number; amount: bigint }
export interface PriceRules {
  reflectorMaxAge: bigint; xlmMaxAge: bigint; usdcMaxAge: bigint; maxDivergenceBps: number; haircutBps: number;
  /** USDC per XLM, scaled by 1e7. */
  minRate: bigint; maxRate: bigint; pricedDeposit: boolean; op: Cap; member: Cap; period: Cap; lifeBps: number; xlmMinBps: number; xlmMaxBps: number;
}
export interface AssetParams {
  schema: 1; version: number; groupId: string; networkId: string; vault: string; authority: string; mode: Mode; usdc: string; xlm: string;
  members: string[]; assets: [AgentLimits, AgentLimits]; pools: PoolRule[]; price: PriceRules[]; expensePayee: string[];
  periodSecs: bigint; agent: string; agentExpiresAt: bigint; approvalDeadline: bigint; expiresAt: bigint; termsHash: string;
}

export class Unreadable extends Error {
  constructor() { super("The rules cannot be read."); this.name = "Unreadable"; }
}
const bad = (): never => { throw new Unreadable(); };
const must = (ok: boolean): void => { if (!ok) bad(); };

type Node =
  | { t: "bool"; v: boolean } | { t: "u32"; v: number } | { t: "u64" | "i128"; v: bigint } | { t: "bytes" | "symbol" | "address"; v: string }
  | { t: "vec"; v: Node[] } | { t: "map"; v: [string, Node][] };

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** Stellar strkey: version byte, key, CRC16-XMODEM, base32. */
function strkey(version: number, key: Uint8Array): string {
  const data = [version, ...key];
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  let bits = 0, held = 0, out = "";
  for (const byte of [...data, crc & 0xff, crc >> 8]) {
    held = ((held << 8) | byte) & 0xffff;
    for (bits += 8; bits >= 5; bits -= 5) out += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(held >> (bits - 5)) & 31];
  }
  return out;
}

function read(data: Uint8Array): Node {
  let at = 0;
  const take = (n: number): Uint8Array => (at + n <= data.length ? data.slice(at, (at += n)) : bad());
  const u32 = (): number => new DataView(take(4).buffer).getUint32(0);
  const big = (n: number): bigint => take(n).reduce((v, b) => (v << 8n) | BigInt(b), 0n);
  const padded = (): Uint8Array => {
    const n = u32();
    must(n <= 64);
    const out = take(n);
    must(take((4 - (n % 4)) % 4).every((b) => b === 0));
    return out;
  };
  const count = (): number => {
    must(u32() === 1);
    const n = u32();
    must(n <= 64);
    return n;
  };
  const value = (depth: number): Node => {
    must(depth <= 6);
    switch (u32()) {
      case 0: { const v = u32(); must(v <= 1); return { t: "bool", v: v === 1 }; }
      case 3: return { t: "u32", v: u32() };
      case 5: return { t: "u64", v: big(8) };
      case 10: return { t: "i128", v: BigInt.asIntN(128, big(16)) };
      case 13: return { t: "bytes", v: hex(padded()) };
      case 15: return { t: "symbol", v: String.fromCharCode(...padded()) };
      case 16: return { t: "vec", v: Array.from({ length: count() }, () => value(depth + 1)) };
      case 17: return {
        t: "map", v: Array.from({ length: count() }, (): [string, Node] => {
          const key = value(depth + 1);
          return key.t === "symbol" ? [key.v, value(depth + 1)] : bad();
        }),
      };
      case 18: {
        const type = u32();
        if (type === 1) return { t: "address", v: strkey(2 << 3, take(32)) };
        must(type === 0 && u32() === 0);
        return { t: "address", v: strkey(6 << 3, take(32)) };
      }
      default: return bad();
    }
  };
  const out = value(0);
  must(at === data.length);
  return out;
}

/** A struct is a map with exactly these keys, in byte order. */
function struct(node: Node | undefined, keys: readonly string[]): Record<string, Node> {
  if (node?.t !== "map" || node.v.length !== keys.length) return bad();
  const sorted = [...keys].sort();
  must(node.v.every(([key], i) => key === sorted[i]));
  return Object.fromEntries(node.v);
}
const list = (n: Node | undefined): Node[] => (n?.t === "vec" ? n.v : bad());
const u32 = (n: Node | undefined): number => (n?.t === "u32" ? n.v : bad());
const u64 = (n: Node | undefined): bigint => (n?.t === "u64" ? n.v : bad());
const amount = (n: Node | undefined): bigint => (n?.t === "i128" && n.v >= 0n ? n.v : bad());
const bytes32 = (n: Node | undefined): string => (n?.t === "bytes" && n.v.length === 64 ? n.v : bad());
const address = (n: Node | undefined): string => (n?.t === "address" ? n.v : bad());
const contract = (n: Node | undefined): string => { const a = address(n); must(a.startsWith("C")); return a; };
const bool = (n: Node | undefined): boolean => (n?.t === "bool" ? n.v : bad());

/** A G or C address whose checksum holds. */
export const isAddress = (text: string): boolean => /^[GC][A-Z2-7]{55}$/.test(text) && strkey(text.startsWith("C") ? 2 << 3 : 6 << 3, addressBytes(text)) === text;

/** The contract's order of addresses: accounts before contracts, then by the raw bytes. */
export const addressKey = (a: string): string => `${a.startsWith("G") ? 0 : 1}${hex(addressBytes(a))}`;

const LIMITS = ["max_action", "max_period_spend", "agent_budget", "min_liquid_bps", "expense_max_op", "expense_max_period"];
function limits(node: Node | undefined): AgentLimits {
  const f = struct(node, LIMITS);
  const minLiquidBps = u32(f.min_liquid_bps);
  must(minLiquidBps <= 10_000);
  return {
    maxAction: amount(f.max_action), maxPeriodSpend: amount(f.max_period_spend), agentBudget: amount(f.agent_budget), minLiquidBps,
    expenseMaxOp: amount(f.expense_max_op), expenseMaxPeriod: amount(f.expense_max_period),
  };
}
function cap(node: Node | undefined): Cap {
  const f = struct(node, ["bps", "amount"]);
  const bps = u32(f.bps);
  must(bps <= 10_000);
  return { bps, amount: amount(f.amount) };
}
const PRICE = ["reflector_max_age", "xlm_max_age", "usdc_max_age", "max_divergence_bps", "haircut_bps", "min_rate", "max_rate",
  "priced_deposit", "op", "member", "period", "life_bps", "xlm_min_bps", "xlm_max_bps"];
function price(node: Node): PriceRules {
  const f = struct(node, PRICE);
  const p: PriceRules = {
    reflectorMaxAge: u64(f.reflector_max_age), xlmMaxAge: u64(f.xlm_max_age), usdcMaxAge: u64(f.usdc_max_age),
    maxDivergenceBps: u32(f.max_divergence_bps), haircutBps: u32(f.haircut_bps), minRate: amount(f.min_rate), maxRate: amount(f.max_rate),
    pricedDeposit: bool(f.priced_deposit), op: cap(f.op), member: cap(f.member), period: cap(f.period), lifeBps: u32(f.life_bps),
    xlmMinBps: u32(f.xlm_min_bps), xlmMaxBps: u32(f.xlm_max_bps),
  };
  must(p.reflectorMaxAge <= 600n && p.xlmMaxAge <= 14_400n && p.usdcMaxAge <= 90_000n);
  must(p.maxDivergenceBps <= 200 && p.haircutBps >= 200 && p.haircutBps <= 2_000);
  must(p.minRate > 0n && p.minRate < p.maxRate);
  must(p.op.bps <= p.member.bps && p.member.bps <= p.period.bps && p.op.amount <= p.member.amount && p.member.amount <= p.period.amount);
  must(p.period.bps <= 1_000 && p.lifeBps >= p.period.bps && p.lifeBps <= 2_000);
  must(p.xlmMinBps <= p.xlmMaxBps && p.xlmMaxBps <= 10_000);
  return p;
}

const TOP = ["schema", "version", "group_id", "network_id", "vault", "authority", "mode", "usdc", "xlm", "members", "assets", "pools",
  "price", "expense_payee", "period_secs", "agent", "agent_expires_at", "approval_deadline", "expires_at", "terms_hash"];
const MODES_BY_NUMBER: readonly Mode[] = ["USDC_ONLY", "XLM_ONLY", "MIXED"];
const ascending = (keys: string[]): boolean => keys.every((k, i) => i === 0 || keys[i - 1]! < k);

export function decodeParams(data: Uint8Array): AssetParams {
  must(data.length <= 20_000);
  const f = struct(read(data), TOP);
  must(u32(f.schema) === 1);
  const code = u32(f.mode);
  // A euro group is the contract's one-coin code 0 with the EURC contract as its coin; that coin belongs nowhere else.
  const first = contract(f.usdc);
  const mode: Mode = code === 0 && first === TOKENS.EURC ? "EURC_ONLY" : MODES_BY_NUMBER[code] ?? bad();
  must((first === TOKENS.EURC) === (mode === "EURC_ONLY") && contract(f.xlm) !== TOKENS.EURC);
  const only = mode === "XLM_ONLY" ? 1 : 0;
  const assets = list(f.assets);
  must(assets.length === 2);
  const p: AssetParams = {
    schema: 1, version: u32(f.version), groupId: bytes32(f.group_id), networkId: bytes32(f.network_id), vault: contract(f.vault),
    authority: contract(f.authority), mode, usdc: first, xlm: contract(f.xlm), members: list(f.members).map(address),
    assets: [limits(assets[0]), limits(assets[1])],
    pools: list(f.pools).map((node) => {
      const r = struct(node, ["pool", "wasm_hash", "asset", "max_exposure_bps"]);
      const asset = u32(r.asset);
      const maxExposureBps = u32(r.max_exposure_bps);
      must((asset === 0 || asset === 1) && (mode === "MIXED" || asset === only));
      must(maxExposureBps > 0 && maxExposureBps <= 10_000);
      return { pool: contract(r.pool), asset: asset as 0 | 1, wasmHash: bytes32(r.wasm_hash), maxExposureBps };
    }),
    price: list(f.price).map(price), expensePayee: list(f.expense_payee).map(address), periodSecs: u64(f.period_secs), agent: address(f.agent),
    agentExpiresAt: u64(f.agent_expires_at), approvalDeadline: u64(f.approval_deadline), expiresAt: u64(f.expires_at), termsHash: bytes32(f.terms_hash),
  };
  must(p.version >= 1 && p.usdc !== p.xlm && p.periodSecs >= 86_400n);
  must(p.members.length >= 1 && p.members.length <= 16 && ascending(p.members.map(addressKey)));
  // A coin the group does not hold has nothing but zeros.
  p.assets.forEach((a, i) => {
    if (mode !== "MIXED" && i !== only) must(Object.values(a).every((v) => v === 0 || v === 0n));
  });
  must(p.pools.length <= 4 && ascending(p.pools.map((r) => `${addressKey(r.pool)} ${r.asset}`)));
  must([0, 1].every((a) => p.pools.filter((r) => r.asset === a).length <= 2));
  must(p.price.length === (mode === "MIXED" ? 1 : 0) && p.expensePayee.length <= 1);
  const fixed = [p.vault, p.authority, p.usdc, p.xlm];
  const pools = p.pools.map((r) => r.pool);
  must(!pools.some((a) => fixed.includes(a)));
  must(p.agent.startsWith("G") && !p.members.includes(p.agent));
  must(!p.expensePayee.some((a) => fixed.includes(a) || a === p.agent || pools.includes(a)));
  return p;
}

/** Lowercase hex, as the server and the shared vectors write it. */
export function fromHex(text: string): Uint8Array<ArrayBuffer> {
  must(text.length > 0 && text.length <= 40_000 && /^([0-9a-f]{2})+$/.test(text));
  return Uint8Array.from(text.match(/../g)!, (h) => parseInt(h, 16));
}
