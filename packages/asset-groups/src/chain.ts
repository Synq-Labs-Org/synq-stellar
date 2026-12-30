/** What a group's three contracts say. Reads only; every number comes from confirmed ledger state. */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { ASSET_MODE_CODE, decodeAssetParams, type DecodedAssetParams } from "@sync-stellar/mandate";
import { contractError } from "./errors.ts";
import { INTERFACE_VERSION, ROLES, type AssetGroup, type Role } from "./types.ts";

export const addressVal = (a: string): xdr.ScVal => Address.fromString(a).toScVal();
export const bytes32Val = (hex: string): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
export const u32Val = (n: number): xdr.ScVal => xdr.ScVal.scvU32(n);
export const u64Val = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "u64" });
export const i128Val = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });
const hex = (v: unknown): string => Buffer.from(v as Uint8Array).toString("hex");

/** Told the ledger each read was answered at, where several reads are shown as one figure. */
export type Seen = (ledger: number) => void;

const read = async <T>(client: ChainClient, contract: string, fn: string, args: readonly xdr.ScVal[] = [], seen?: Seen): Promise<T> => {
  const found = await readContract(client, contract, fn, args);
  seen?.(found.ledger);
  return found.value as T;
};

/**
 * Each named contract must still run the code recorded for it. Exits ask only for the vault: a broken mandate or
 * authority never holds money back.
 */
export async function verifyCode(client: ChainClient, group: AssetGroup, roles: readonly Role[] = ROLES): Promise<void> {
  if (group.interfaceVersion !== INTERFACE_VERSION) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "code" });
  for (const role of roles) {
    if ((await readContractIdentity(client, group.addresses[role])).wasmHash !== group.hashes[role]) {
      throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "code" });
    }
  }
}

/** Code and links both ways: the three name each other, the two assets, the mode and the recorded group. */
export async function verifyLinks(client: ChainClient, group: AssetGroup): Promise<void> {
  await verifyCode(client, group);
  const { mandate, authority, vault } = group.addresses;
  const [v, m, a] = await Promise.all([
    read<Record<string, unknown>>(client, vault, "config"), read<Record<string, unknown>>(client, mandate, "config"),
    read<unknown[]>(client, authority, "config"),
  ]);
  const mode = ASSET_MODE_CODE[group.mode];
  const same = (x: unknown, y: unknown) => x === y;
  const founders = (m.founders as string[] | undefined) ?? [];
  const ok = v && m && a
    && same(v.mode, mode) && same(v.mandate, mandate) && same(v.authority, authority) && same(v.usdc, group.usdc) && same(v.xlm, group.xlm)
    && same(v.allow_priced_deposit, group.pricedAllowed)
    && same(m.vault, vault) && same(m.authority, authority) && same(m.mode, mode) && same(m.usdc, group.usdc) && same(m.xlm, group.xlm)
    && hex(m.group_id) === group.chainGroupId && hex(m.vault_hash) === group.hashes.vault && hex(m.authority_hash) === group.hashes.authority
    && founders.length === group.founders.length && founders.every((f, i) => f === group.founders[i])
    && same(a[0], mandate) && same(a[1], vault);
  if (!ok) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "links" });
}

export interface Book { readonly free: [bigint, bigint]; readonly earmarked: [bigint, bigint]; readonly totalShares: bigint; readonly locked: bigint }
export async function readBook(client: ChainClient, vault: string, seen?: Seen): Promise<Book> {
  const b = await read<{ free: [bigint, bigint]; earmarked: [bigint, bigint]; total_shares: bigint; locked: bigint }>(client, vault, "book", [], seen);
  return { free: b.free, earmarked: b.earmarked, totalShares: b.total_shares, locked: b.locked };
}
/** Everything held of each asset, cash and pool positions, as `[usdc, xlm]`, and the ledger it was read at. */
export async function readValuation(client: ChainClient, vault: string): Promise<{ held: [bigint, bigint]; ledger: number }> {
  const found = await readContract(client, vault, "valuation");
  return { held: found.value as [bigint, bigint], ledger: found.ledger };
}
export const readPools = async (client: ChainClient, vault: string, seen?: Seen): Promise<{ pool: string; asset: number }[]> =>
  (await read<{ pool: string; asset: number }[] | null>(client, vault, "pools", [], seen)) ?? [];
export const readHolders = async (client: ChainClient, vault: string): Promise<string[]> => (await read<string[] | null>(client, vault, "holders")) ?? [];
/** Whether the coin's issuer has frozen what `holder` holds of it. */
export const readFrozen = async (client: ChainClient, token: string, holder: string): Promise<boolean> =>
  !(await read<boolean>(client, token, "authorized", [addressVal(holder)]));

export const readShares = (client: ChainClient, vault: string, member: string, fn: "shares" | "locked" = "shares", seen?: Seen) =>
  read<bigint>(client, vault, fn, [addressVal(member)], seen);
export const previewRedeem = (client: ChainClient, vault: string, shares: bigint, seen?: Seen) =>
  read<[bigint, bigint]>(client, vault, "preview_redeem", [i128Val(shares)], seen);

export interface Band { lo_num: bigint; lo_den: bigint; hi_num: bigint; hi_den: bigint }
/** The vault's own price band, both sources at once. A missing, zero or inverted answer is refused here as well. */
export async function readPrice(client: ChainClient, vault: string): Promise<Band> {
  const b = await read<Band | null>(client, vault, "price");
  if (!b || [b.lo_num, b.lo_den, b.hi_num, b.hi_den].some((n) => typeof n !== "bigint" || n <= 0n) || b.lo_num * b.hi_den > b.hi_num * b.lo_den) {
    throw new Refusal("READ_UNAVAILABLE", { field: "price" });
  }
  return b;
}

export interface PriceFeed { source: "REFLECTOR" | "CHAINLINK"; pair: "XLM/USD" | "USDC/USD"; contract: string; time: string | null }
/**
 * When each record behind the vault's price was written: the two sources its own config names, asked as it asks them.
 * Shown to people; no decision here rests on it.
 */
export async function readPriceFeeds(client: ChainClient, vault: string): Promise<PriceFeed[]> {
  const config = await read<{ oracle?: { reflector: string; chainlink: string; feed_xlm: Uint8Array; feed_usdc: Uint8Array }[] }>(client, vault, "config")
    .catch(() => null);
  const o = config?.oracle?.[0];
  if (!o) return [];
  const symbol = (name: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(name)]);
  const at = async (contract: string, fn: string, args: readonly xdr.ScVal[]): Promise<string | null> => {
    try {
      const found = await read<{ timestamp?: bigint } | null>(client, contract, fn, args);
      return typeof found?.timestamp === "bigint" ? new Date(Number(found.timestamp) * 1000).toISOString() : null;
    } catch {
      return null;
    }
  };
  const feeds = [
    { source: "REFLECTOR", pair: "XLM/USD", contract: o.reflector, fn: "lastprice", args: [symbol("XLM")] },
    { source: "REFLECTOR", pair: "USDC/USD", contract: o.reflector, fn: "lastprice", args: [symbol("USDC")] },
    { source: "CHAINLINK", pair: "XLM/USD", contract: o.chainlink, fn: "latest_round", args: [xdr.ScVal.scvBytes(Buffer.from(o.feed_xlm)), u32Val(18)] },
    { source: "CHAINLINK", pair: "USDC/USD", contract: o.chainlink, fn: "latest_round", args: [xdr.ScVal.scvBytes(Buffer.from(o.feed_usdc)), u32Val(18)] },
  ] as const;
  return Promise.all(feeds.map(async ({ source, pair, contract, fn, args }) => ({ source, pair, contract, time: await at(contract, fn, args) })));
}

export interface Quote {
  shares: bigint; priced: boolean; value: bigint; held: bigint; lo_num: bigint; lo_den: bigint; hi_num: bigint; hi_den: bigint;
}
export const previewDeposit = (client: ChainClient, vault: string, asset: number, amount: bigint) =>
  read<Quote>(client, vault, "preview_deposit", [u32Val(asset), i128Val(amount)]);
export const previewRatio = (client: ChainClient, vault: string, maxUsdc: bigint, maxXlm: bigint) =>
  read<[bigint, bigint, bigint]>(client, vault, "preview_deposit_ratio", [i128Val(maxUsdc), i128Val(maxXlm)]);

export interface ChainRequest { shares: bigint; min_usdc: bigint; min_xlm: bigint; deadline: bigint; earmark: [bigint, bigint] }
export async function readRequest(client: ChainClient, vault: string, member: string, id: string): Promise<{ request: ChainRequest | null; ledger: number }> {
  const found = await readContract(client, vault, "request", [addressVal(member), bytes32Val(id)]);
  return { request: (found.value as ChainRequest | null | undefined) ?? null, ledger: found.ledger };
}

export type Terms = DecodedAssetParams;
export interface ActiveTerms extends Terms { epoch: number; paused: boolean; agentRevoked: boolean }

/** The terms exactly as stored: decoded from the contract's own bytes, so what is described is what is hashed. */
function termsOf(raw: xdr.ScVal, hash: unknown): Terms {
  const params = raw.type === "scvMap" ? raw.map?.find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === "params")?.val : undefined;
  if (!params) throw new Refusal("READ_FAILED", { fn: "terms" });
  const decoded = decodeAssetParams(params.toXdr("hex"));
  if (decoded.hash !== hex(hash)) throw new Refusal("READ_FAILED", { fn: "terms" });
  return decoded;
}

export async function readActive(client: ChainClient, mandate: string): Promise<ActiveTerms | null> {
  const found = await readContract(client, mandate, "active");
  const v = found.value as { hash: Uint8Array; epoch: number; paused: boolean; agent_revoked: boolean } | null | undefined;
  return v ? { ...termsOf(found.raw, v.hash), epoch: v.epoch, paused: v.paused, agentRevoked: v.agent_revoked } : null;
}

export interface ProposedTerms extends Terms { proposer: string }

export async function readProposal(client: ChainClient, mandate: string): Promise<ProposedTerms | null> {
  const found = await readContract(client, mandate, "proposal");
  const v = found.value as { hash: Uint8Array; proposer: string } | null | undefined;
  return v ? { ...termsOf(found.raw, v.hash), proposer: v.proposer } : null;
}

export const readApproved = async (client: ChainClient, mandate: string, hash: string, member: string): Promise<boolean> =>
  (await read<boolean>(client, mandate, "approved", [bytes32Val(hash), addressVal(member)])) === true;

/** Who of `holders` signed the active version. Null when that cannot be read, which every caller treats as "not all". */
export async function readApprovedHolders(client: ChainClient, mandate: string, activeHash: string, holders: readonly string[]): Promise<string[] | null> {
  try {
    const answers = await Promise.all(holders.map((h) => readApproved(client, mandate, activeHash, h)));
    return holders.filter((_, i) => answers[i]);
  } catch {
    return null;
  }
}

/** Holders whom proposed rules leave out, and whether each has signed them. Null when that cannot be read. */
export async function readOutsideHolders(client: ChainClient, at: { mandate: string; vault: string }, hash: string, members: readonly string[]):
Promise<{ address: string; approved: boolean }[] | null> {
  try {
    const outside = (await readHolders(client, at.vault)).filter((h) => !members.includes(h));
    return await Promise.all(outside.map(async (address) => ({ address, approved: await readApproved(client, at.mandate, hash, address) })));
  } catch {
    return null;
  }
}

/** How an address stands against the active version, and since when that version is active. Refused without one. */
export const readConsent = (client: ChainClient, mandate: string, holder: string) =>
  read<{ member: boolean; pending: boolean; approved: boolean; active_since: bigint }>(client, mandate, "consent", [addressVal(holder)]);

export const closeTime = async (client: ChainClient): Promise<bigint> => BigInt((await (await client.rpc()).getLatestLedger()).closeTime);
export { contractError };
