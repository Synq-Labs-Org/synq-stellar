/**
 * What a coin group's pages read of its money and rules, read once for the header's line and every tab. A page rendered
 * on its own provides it itself. A failed reload keeps no older data.
 */
import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { AssetBalances, AssetHolders, AssetTermsView, AssetWithdrawalList } from "@sync-stellar/schemas";
import { useResource, type Resource } from "../../lib/hooks.ts";
import { dateTime } from "../../lib/network.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";

export interface GroupReads {
  balances: Resource<AssetBalances & { readAt: string }>;
  terms: Resource<AssetTermsView>;
  holders: Resource<AssetHolders>;
  withdrawals: Resource<AssetWithdrawalList>;
  /** Reads all four again, after something was signed or cancelled. */
  reload: () => void;
}

const Reads = createContext<GroupReads | null>(null);

/** `enabled` only for a group known to hold coins. `revision` reads again when it moves, without blanking the page. */
export function GroupReadsProvider({ groupId, enabled = true, revision = "", children }: { groupId: string; enabled?: boolean; revision?: string; children: ReactNode }) {
  const params = { id: groupId };
  const off = async () => null as never;
  const key = (name: string) => `${name}:${groupId}:${enabled}`;
  const every = (ms: number) => (enabled ? ms : undefined);
  const balances = useResource<AssetBalances & { readAt: string }>(key("asset-balances"), enabled ? async (signal) => {
    const read = await assetApi("assetBalances", { params, signal });
    return { ...read, readAt: dateTime(Date.now()) };
  } : off, every(15_000), revision);
  const terms = useResource<AssetTermsView>(key("asset-terms"), enabled ? (signal) => assetApi("assetTerms", { params, signal }) : off, every(15_000), revision);
  const holders = useResource<AssetHolders>(key("asset-holders"), enabled ? (signal) => assetApi("assetHolders", { params, signal }) : off, every(30_000), revision);
  const withdrawals = useResource<AssetWithdrawalList>(key("asset-withdrawals"), enabled ? (signal) => assetApi("assetWithdrawals", { params, signal }) : off, every(10_000), revision);
  const value = useMemo<GroupReads>(() => ({
    balances, terms, holders, withdrawals,
    reload: () => { balances.reload(); terms.reload(); holders.reload(); withdrawals.reload(); },
  }), [balances.data, balances.error, balances.loading, terms.data, terms.error, terms.loading, holders.data, holders.error, holders.loading,
    withdrawals.data, withdrawals.error, withdrawals.loading]);
  return <Reads.Provider value={value}>{children}</Reads.Provider>;
}

export function useGroupReads(): GroupReads {
  const reads = useContext(Reads);
  if (!reads) throw new Error("No GroupReadsProvider above.");
  return reads;
}

/** The reads already above, or new ones for a page that stands alone. */
export function EnsureGroupReads({ groupId, children }: { groupId: string; children: ReactNode }) {
  return useContext(Reads) ? <>{children}</> : <GroupReadsProvider groupId={groupId}>{children}</GroupReadsProvider>;
}
