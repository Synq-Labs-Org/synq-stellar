/**
 * The goal vault's terms, ids and calls, with no dependencies: the server and the browser build them from the same code.
 * The id is the SHA-256 of the XDR of (contract, terms), exactly as the contract computes it
 * (vectors/terms.json is made by the contract's own test).
 */
import type { Invocation, InvocationArg } from "./wire.ts";

export const TESTNET_GOALS = {
  contract: "CDNPPKCJAJY527TNIOFUOS6TNSSHTU6MZFATA45EBCSKJOKAQFVQIE6Y",
  wasmHash: "43112008a1ff9a742ce2f518bb3c36902d9b5f44ce3e23ac2e6c0074b5dba0ae",
} as const;

/** The coins a goal may be in. A test holds this list to the registry's, so that a new coin is added here too. */
export const GOAL_COINS = [
  { symbol: "USDC", contract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA" },
  { symbol: "XLM", contract: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" },
] as const;
export type GoalCoin = (typeof GOAL_COINS)[number]["symbol"];
export const coinContract = (symbol: string): string | null => GOAL_COINS.find((c) => c.symbol === symbol)?.contract ?? null;
export const coinSymbol = (contract: string): GoalCoin | null => GOAL_COINS.find((c) => c.contract === contract)?.symbol ?? null;

export const MAX_MEMBERS = 16;
export const MIN_TARGET = 10_000n;
export const MAX_GOAL_SECS = 365 * 86_400;
export const COMMIT_SECS = 7 * 86_400;

export interface Terms {
  readonly creator: string;
  readonly members: readonly string[];
  readonly token: string;
  readonly payee: string;
  readonly target: bigint;
  /** Unix seconds. */
  readonly deadline: bigint;
  readonly noteHash: string;
  readonly salt: string;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function crc16(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}

/** The kind and key of a G or C address. A wrong checksum is refused. */
export function addressParts(address: string): { account: boolean; key: Uint8Array } {
  if (!/^[GC][A-Z2-7]{55}$/.test(address)) throw new Error("not an address");
  let bits = 0, held = 0;
  const out: number[] = [];
  for (const letter of address) {
    held = ((held << 5) | ALPHABET.indexOf(letter)) & 0xfff;
    bits += 5;
    if (bits >= 8) out.push((held >> (bits -= 8)) & 255);
  }
  const bytes = new Uint8Array(out);
  const crc = crc16(bytes.subarray(0, 33));
  if (bytes.length !== 35 || bytes[33] !== (crc & 255) || bytes[34] !== crc >> 8) throw new Error("not an address");
  return { account: address[0] === "G", key: bytes.slice(1, 33) };
}
export function isAddress(address: string): boolean {
  try {
    addressParts(address);
    return true;
  } catch {
    return false;
  }
}

const join = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const u32 = (n: number): Uint8Array => { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, n); return out; };
const u64 = (n: bigint): Uint8Array => { const out = new Uint8Array(8); new DataView(out.buffer).setBigUint64(0, n); return out; };
const fromHex = (hex: string): Uint8Array => {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("not 32 bytes");
  return Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
};
export const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));

// ScVal XDR: the few shapes a goal's terms are made of.
const scAddress = (a: string): Uint8Array => {
  const { account, key } = addressParts(a);
  return join(u32(18), account ? join(u32(0), u32(0), key) : join(u32(1), key));
};
const scSymbol = (name: string): Uint8Array => {
  const text = new TextEncoder().encode(name);
  return join(u32(15), u32(text.length), text, new Uint8Array((4 - (text.length % 4)) % 4));
};
const scBytes32 = (hex: string): Uint8Array => join(u32(13), u32(32), fromHex(hex));
const scI128 = (n: bigint): Uint8Array => {
  if (n < -(1n << 127n) || n >= 1n << 127n) throw new Error("not an i128");
  const all = BigInt.asUintN(128, n);
  return join(u32(10), u64(all >> 64n), u64(BigInt.asUintN(64, all)));
};
const scVec = (items: readonly Uint8Array[]): Uint8Array => join(u32(16), u32(1), u32(items.length), ...items);

/** A Rust struct is a map with its field names in order. */
export function encodeTerms(t: Terms): Uint8Array<ArrayBuffer> {
  const fields: [string, Uint8Array][] = [
    ["creator", scAddress(t.creator)], ["deadline", join(u32(5), u64(t.deadline))], ["members", scVec(t.members.map(scAddress))],
    ["note_hash", scBytes32(t.noteHash)], ["payee", scAddress(t.payee)], ["salt", scBytes32(t.salt)], ["target", scI128(t.target)], ["token", scAddress(t.token)],
  ];
  return join(u32(17), u32(1), u32(fields.length), ...fields.flatMap(([name, value]) => [scSymbol(name), value]));
}

const sha256 = async (data: Uint8Array<ArrayBuffer>): Promise<string> => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));

export const goalId = (contract: string, terms: Terms): Promise<string> => sha256(join(scVec([scAddress(contract), encodeTerms(terms)])));

/** What the terms' note hash is made from: the title and note exactly as they are kept and shown. */
export const noteHash = (title: string, note: string): Promise<string> =>
  sha256(join(new TextEncoder().encode(JSON.stringify([title, note]))));

/** One thing a member signs. Every value is what the screen shows or what the member typed. */
export type GoalAction =
  | { fn: "create"; terms: Terms }
  | { fn: "give"; member: string; id: string; token: string; amount: bigint }
  | {
    fn: "give_from_vault"; member: string; id: string; token: string; amount: bigint; vault: string; shares: bigint;
    /** The vault's minimums in its coin order: USDC, XLM. */
    minUsdc: bigint; minXlm: bigint; opId: string;
  }
  | { fn: "take_back"; member: string; id: string; amount: bigint }
  | { fn: "cancel"; id: string };

const address = (name: string, value: string): InvocationArg => ({ name, type: "address", value });
const bytes32 = (name: string, value: string): InvocationArg => ({ name, type: "bytes32", value });
const i128 = (name: string, value: bigint): InvocationArg => ({ name, type: "i128", value: String(value) });
const scval = (name: string, value: Uint8Array): InvocationArg => ({ name, type: "scval", value: toBase64(value) });

/** The whole tree of calls of one action: what the authorization entry must hold, and nothing else. */
export function expectedInvocation(action: GoalAction, contract: string = TESTNET_GOALS.contract): Invocation {
  const root = (args: InvocationArg[], subInvocations: Invocation["subInvocations"] = []): Invocation =>
    ({ contract, function: action.fn, args, subInvocations });
  const take = (token: string, from: string, amount: bigint): Invocation["subInvocations"][number] =>
    ({ contract: token, function: "transfer", args: [address("from", from), address("to", contract), i128("amount", amount)] });
  switch (action.fn) {
    case "create":
      return root([scval("terms", encodeTerms(action.terms))]);
    case "give":
      return root([address("member", action.member), bytes32("id", action.id), i128("amount", action.amount)],
        [take(action.token, action.member, action.amount)]);
    case "give_from_vault": {
      const redemption = [address("member", action.member), i128("shares", action.shares), i128("min_usdc", action.minUsdc), i128("min_xlm", action.minXlm),
        scval("forfeit", scVec([])), bytes32("op_id", action.opId)];
      return root(
        [address("member", action.member), bytes32("id", action.id), i128("amount", action.amount), address("vault", action.vault),
          i128("shares", action.shares), i128("min_usdc", action.minUsdc), i128("min_xlm", action.minXlm), bytes32("op_id", action.opId)],
        [{ contract: action.vault, function: "redeem_in_kind", args: redemption }, take(action.token, action.member, action.amount)]);
    }
    case "take_back":
      return root([address("member", action.member), bytes32("id", action.id), i128("amount", action.amount)]);
    case "cancel":
      return root([bytes32("id", action.id)]);
  }
}

export interface NewGoal {
  title: string; note: string; asset: string; target: bigint | null; deadline: number; payee: string; members: number;
}

/** What is wrong with a new goal, in plain words. Empty when it can be prepared. */
export function newGoalProblems(g: NewGoal, nowSeconds: number): string[] {
  const found: string[] = [];
  if (!g.title.trim()) found.push("Give the goal a name.");
  else if (g.title.length > 80) found.push("The name is longer than 80 letters.");
  if (g.note.length > 500) found.push("The note is longer than 500 letters.");
  if (!coinContract(g.asset)) found.push("This coin cannot be used for a goal.");
  if (g.target === null || g.target < MIN_TARGET) found.push("The amount is too small.");
  if (!(g.deadline > nowSeconds)) found.push("The date has passed.");
  else if (g.deadline - nowSeconds > MAX_GOAL_SECS) found.push("The date is more than a year away.");
  if (g.members < 1 || g.members > MAX_MEMBERS) found.push(`A goal can have 1 to ${MAX_MEMBERS} people.`);
  if (!isAddress(g.payee)) found.push("The address to pay is not a Stellar address.");
  else if (g.payee === TESTNET_GOALS.contract || GOAL_COINS.some((c) => c.contract === g.payee)) found.push("Money sent to this address could never come out.");
  return found;
}
