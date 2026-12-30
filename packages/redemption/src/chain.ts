/** What a vault says now about its exits. Reads only; every number comes from confirmed ledger state. */
import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { readBalances, readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { readVenueHolding, type ReadPart } from "./venue.ts";

export interface OpenRequest { readonly id: bigint; readonly member: string; readonly shares: bigint; readonly minOut: bigint; readonly deadline: bigint; readonly earmarked: bigint }
export interface PoolState { readonly pool: string; readonly position: bigint; readonly cash: bigint }
/** A venue position that is not known to be empty. `exitNow` is what it could raise now in base atoms; null is not known. */
export interface VenueState { readonly venue: string; readonly exitNow: bigint | null }
export interface Valuation { readonly idle: bigint; readonly nav: bigint; readonly totalShares: bigint }

export interface VaultView {
  readonly now: bigint;
  /** null while the vault cannot price itself (debt in another asset, or a pool that does not answer). */
  readonly valuation: Valuation | null;
  readonly requests: readonly OpenRequest[];
  readonly pools: readonly PoolState[];
  readonly venues: readonly VenueState[];
  /** Ids this node shows as handed out and since removed. An id it has never heard of is not one of them. */
  readonly gone: readonly bigint[];
}

/** A venue that refuses one read leaves that figure unknown. A node that does not answer still fails the whole pass. */
const known: ReadPart = (read) => read().catch((error: unknown) => {
  if (error instanceof Refusal && ["READ_FAILED", "RESTORE_REQUIRED"].includes(error.code)) return null;
  throw error;
});

export const u64 = (v: bigint): xdr.ScVal => nativeToScVal(v, { type: "u64" });
export const addressVal = (a: string): xdr.ScVal => Address.fromString(a).toScVal();

/** A persistent entry the vault has no view for, and the ledger it was read at. null when it was never written. */
async function storedAt(client: ChainClient, vault: string, name: string): Promise<{ value: unknown; ledger: number }> {
  const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(vault).toScAddress(), key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]),
    durability: xdr.ContractDataDurability.persistent,
  }));
  const response = await (await client.rpc()).getLedgerEntries(key);
  const entry = response.entries[0]?.val;
  return { value: entry?.type === "contractData" ? scValToNative(entry.contractData.val) : null, ledger: response.latestLedger };
}

export const stored = async (client: ChainClient, vault: string, name: string): Promise<unknown> => (await storedAt(client, vault, name)).value;

/** Request ids are handed out 1, 2, 3, so this bounds every request that can exist, whatever the event retention. */
export async function nextRequestId(client: ChainClient, vault: string): Promise<{ next: bigint; ledger: number }> {
  const { value, ledger } = await storedAt(client, vault, "NextRequest");
  return { next: BigInt((value as bigint | null) ?? 1n), ledger };
}

async function requestAt(client: ChainClient, vault: string, id: bigint): Promise<{ request: OpenRequest | null; ledger: number }> {
  const read = await readContract(client, vault, "request", [u64(id)]);
  const r = read.value as { id: bigint; member: string; shares: bigint; min_out: bigint; deadline: bigint; earmarked: bigint } | null | undefined;
  return { ledger: read.ledger, request: r ? { id: r.id, member: r.member, shares: r.shares, minOut: r.min_out, deadline: r.deadline, earmarked: r.earmarked } : null };
}

export const readRequest = async (client: ChainClient, vault: string, id: bigint): Promise<OpenRequest | null> => (await requestAt(client, vault, id)).request;

/** `ids` were all handed out as of ledger `asOf`, so an empty answer from a node at least that far means removed. */
export async function readVault(client: ChainClient, vault: string, asset: string, ids: readonly bigint[], asOf: number): Promise<VaultView> {
  const now = BigInt((await (await client.rpc()).getLatestLedger()).closeTime);
  const requests: OpenRequest[] = [];
  const gone: bigint[] = [];
  for (const id of ids) {
    const found = await requestAt(client, vault, id);
    if (found.request) requests.push(found.request);
    else if (found.ledger >= asOf) gone.push(id);
  }
  if (!requests.length) return { now, valuation: null, requests, pools: [], venues: [], gone };
  let valuation: Valuation | null = null;
  const pools: PoolState[] = [];
  const venues: VenueState[] = [];
  try {
    const v = (await readContract(client, vault, "valuation")).value as { idle: bigint; nav: bigint; total_shares: bigint };
    valuation = { idle: v.idle, nav: v.nav, totalShares: v.total_shares };
    for (const pool of ((await stored(client, vault, "Pools")) as string[] | null) ?? []) {
      const p = (await readContract(client, vault, "position", [addressVal(pool)])).value as { supply: bigint; collateral: bigint };
      const [cash] = await readBalances(client, [{ token: asset, holder: pool }]);
      pools.push({ pool, position: p.supply + p.collateral, cash: cash!.atoms });
    }
    for (const venue of ((await stored(client, vault, "List")) as string[] | null) ?? []) {
      const found = await readVenueHolding(client, vault, venue, known);
      if (found.backed !== 0n) venues.push({ venue, exitNow: found.exitNow });
    }
  } catch (error) {
    if (!(error instanceof Refusal) || !["READ_FAILED", "RESTORE_REQUIRED"].includes(error.code)) throw error;
    valuation = null;
  }
  return { now, valuation, requests, pools, venues, gone };
}
