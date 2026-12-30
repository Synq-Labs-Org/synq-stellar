/**
 * What the browser reads from the network itself, so that a compromised server cannot answer for it: the code and the
 * recorded links of a contract, and the current ledger. The address of the node is fixed in this build. No answer, or
 * one that cannot be read, is an error: whoever asks must then refuse. Never ask on the way out of a group, because a
 * node that is down must not keep a member's money in.
 */
import { boundedLedgerMs } from "@sync-stellar/domain/ledger-time";
import { addressBytes, strkey } from "./signing.ts";

export const NODE_URL = "https://soroban-testnet.stellar.org";
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 262_144;

export class NoAnswer extends Error {
  constructor() { super("The network could not be asked directly, so nothing is signed. Try again in a moment."); this.name = "NoAnswer"; }
}

/** A contract's code hash, and the addresses its `Config` record names, by field. */
export interface ContractFacts { code: string; links: ReadonlyMap<string, string> }

const bad = (): never => { throw new NoAnswer(); };
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const base64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const bytesOf = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** LedgerKey of a contract's instance: contract data, the address, the instance key, persistent. */
function instanceKey(address: string): Uint8Array {
  const id = addressBytes(address);
  if (!address.startsWith("C") || id.length !== 32) return bad();
  const key = new Uint8Array(48);
  key.set([0, 0, 0, 6, 0, 0, 0, 1], 0);
  key.set(id, 8);
  key.set([0, 0, 0, 20, 0, 0, 0, 1], 40);
  return key;
}

type Node = { t: "symbol" | "address"; v: string } | { t: "vec"; v: Node[] } | { t: "map"; v: [Node, Node][] } | { t: "other" };

/** One contract instance entry: the address, its code and its instance storage. Strict: all of it must be understood. */
function readInstance(data: Uint8Array): { address: string; facts: ContractFacts } {
  let at = 0;
  const take = (n: number): Uint8Array => (n >= 0 && at + n <= data.length ? data.slice(at, (at += n)) : bad());
  const u32 = (): number => new DataView(take(4).buffer).getUint32(0);
  const is = (n: number): void => { if (u32() !== n) bad(); };
  const padded = (): Uint8Array => { const n = u32(); const b = take(n); take((4 - (n % 4)) % 4); return b; };
  const address = (): string => {
    const kind = u32();
    if (kind === 0) { is(0); return strkey(6 << 3, take(32)); }
    return kind === 1 ? strkey(2 << 3, take(32)) : bad();
  };
  const entries = (depth: number): [Node, Node][] => { const n = u32(); return n > 1000 ? bad() : Array.from({ length: n }, () => [value(depth), value(depth)]); };
  const value = (depth: number): Node => {
    if (depth > 12) return bad();
    switch (u32()) {
      case 0: case 3: case 4: take(4); return { t: "other" };
      case 1: return { t: "other" };
      case 5: case 6: case 7: case 8: take(8); return { t: "other" };
      case 9: case 10: take(16); return { t: "other" };
      case 11: case 12: take(32); return { t: "other" };
      case 13: case 14: padded(); return { t: "other" };
      case 15: return { t: "symbol", v: new TextDecoder().decode(padded()) };
      case 16: { is(1); const n = u32(); return n > 1000 ? bad() : { t: "vec", v: Array.from({ length: n }, () => value(depth + 1)) }; }
      case 17: is(1); return { t: "map", v: entries(depth + 1) };
      case 18: return { t: "address", v: address() };
      default: return bad();
    }
  };
  is(6); is(0);
  const own = address();
  is(20); is(1); is(19); is(0);
  const code = hex(take(32));
  const present = u32();
  const storage = present === 1 ? entries(0) : present === 0 ? [] : bad();
  if (at !== data.length) bad();
  const links = new Map<string, string>();
  for (const [key, held] of storage) {
    if (key.t !== "vec" || key.v.length !== 1 || key.v[0]!.t !== "symbol") continue;
    const name = key.v[0]!.v;
    if (name === "Config" && held.t === "map") {
      for (const [field, v] of held.v) if (field.t === "symbol" && v.t === "address") links.set(field.v, v.v);
    } else if (name === "Config" && held.t === "vec" && held.v.length === 2 && held.v[0]!.t === "address" && held.v[1]!.t === "address") {
      // AssetAuthority stores (mandate, vault) as a two-address tuple under Config.
      links.set("mandate", held.v[0]!.v);
      links.set("vault", held.v[1]!.v);
    } else if ((name === "Mandate" || name === "Vault") && held.t === "address") {
      // The older Authority stores Mandate and Vault as separate instance entries.
      links.set(name, held.v);
    }
  }
  return { address: own, facts: { code, links } };
}

async function ask(method: string, params?: unknown): Promise<Record<string, unknown>> {
  try {
    const response = await fetch(NODE_URL, {
      method: "POST", headers: { "content-type": "application/json" }, credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(TIMEOUT_MS), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
    const text = await response.text();
    if (!response.ok || text.length > MAX_BYTES) return bad();
    const { result } = JSON.parse(text) as { result?: Record<string, unknown> };
    return result && typeof result === "object" ? result : bad();
  } catch { return bad(); }
}

/** The number of the ledger that closed last. Asked of the health check: the ledger's own answer is over a megabyte. */
export async function currentLedger(): Promise<number> {
  const { status, latestLedger } = await ask("getHealth");
  return status === "healthy" && typeof latestLedger === "number" && Number.isSafeInteger(latestLedger) && latestLedger > 0 ? latestLedger : bad();
}

/** LedgerKey of the network setting SCP_TIMING: config setting, number 16. */
const TIMING_KEY = "AAAACAAAABA=";
const TIMING_KEPT_MS = 5 * 60_000;
let timing: { ms: number; at: number } | null = null;

/**
 * The network's target close time, held to its bounds, from the node and never from the server. An error if the node does
 * not give it. `fresh` asks again instead of using the answer of the last five minutes.
 */
export async function ledgerTargetMs(fresh = false): Promise<number> {
  if (!fresh && timing && Date.now() - timing.at < TIMING_KEPT_MS) return timing.ms;
  const { entries } = await ask("getLedgerEntries", { keys: [TIMING_KEY] });
  const data = Array.isArray(entries) && entries.length === 1 ? bytesOf(String((entries[0] as { xdr?: unknown }).xdr)) : bad();
  if (data.length < 12) return bad();
  const view = new DataView(data.buffer);
  if (view.getUint32(0) !== 8 || view.getUint32(4) !== 16) return bad();
  timing = { ms: boundedLedgerMs(view.getUint32(8)), at: Date.now() };
  return timing.ms;
}

/** Every contract asked about, or an error: one that does not exist or has expired is never left out quietly. */
export async function contractFacts(addresses: readonly string[]): Promise<ReadonlyMap<string, ContractFacts>> {
  const wanted = [...new Set(addresses)];
  const { entries } = await ask("getLedgerEntries", { keys: wanted.map((a) => base64(instanceKey(a))) });
  if (!Array.isArray(entries)) return bad();
  const found = new Map<string, ContractFacts>();
  try {
    for (const entry of entries as { xdr: string }[]) {
      const { address, facts } = readInstance(bytesOf(entry.xdr));
      found.set(address, facts);
    }
  } catch { return bad(); }
  return wanted.every((a) => found.has(a)) ? found : bad();
}
