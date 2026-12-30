/** Group ids this tab has seen to hold USDC, XLM or both, so that a failed read does not show them as old groups. */
import { useSyncExternalStore } from "react";
const KEY = "sync.asset-groups";
const listeners = new Set<() => void>();
const load = (): string[] => {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as string[]; } catch { return []; }
};
export const isAssetGroup = (groupId: string): boolean => load().includes(groupId);
export function rememberAssetGroup(groupId: string): void {
  if (isAssetGroup(groupId)) return;
  try { sessionStorage.setItem(KEY, JSON.stringify([...load(), groupId])); } catch { /* this visit only */ }
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
/** For what is drawn outside the group's page: true as soon as the group has been read to be one of these. */
export const useAssetKind = (groupId: string | null | undefined): boolean => useSyncExternalStore(subscribe, () => !!groupId && isAssetGroup(groupId));

/** Locally remembered contract addresses for a group, saved only after checking them directly on the node. */
export interface KnownContracts { vault: string; mandate: string; authority: string }
const CONTRACTS_PREFIX = "sync.group-contracts:";
const isContract = (v: unknown): v is string => typeof v === "string" && /^C[A-Z2-7]{55}$/.test(v);

export function rememberedGroupContracts(groupId: string): KnownContracts | null {
  try {
    const raw = localStorage.getItem(`${CONTRACTS_PREFIX}${groupId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<KnownContracts>;
    return isContract(parsed.vault) && isContract(parsed.mandate) && isContract(parsed.authority)
      ? { vault: parsed.vault, mandate: parsed.mandate, authority: parsed.authority } : null;
  } catch { return null; }
}

export function rememberGroupContracts(groupId: string, contracts: KnownContracts): void {
  if (!isContract(contracts.vault) || !isContract(contracts.mandate) || !isContract(contracts.authority)) return;
  try {
    localStorage.setItem(`${CONTRACTS_PREFIX}${groupId}`, JSON.stringify({ vault: contracts.vault, mandate: contracts.mandate, authority: contracts.authority }));
  } catch { /* exits still work without local memory */ }
}
