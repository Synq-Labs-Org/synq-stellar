/**
 * What the maker of a group chose for it to hold, until its contracts are set up. Kept in this browser only: nothing is
 * on the server or the ledger until then, and the maker can choose again from the members page.
 */
import { useSyncExternalStore } from "react";
import type { Mode } from "./asset-groups.ts";

export interface Choice { mode: Mode; priced?: boolean }
const key = (groupId: string) => `sync.asset-setup:${groupId}`;
const listeners = new Set<() => void>();
const read = (groupId: string): string | null => {
  try { return localStorage.getItem(key(groupId)); } catch { return null; }
};

export function chooseAssetGroup(groupId: string, choice: Choice | null): void {
  try {
    if (choice) localStorage.setItem(key(groupId), JSON.stringify(choice));
    else localStorage.removeItem(key(groupId));
  } catch { /* the maker chooses again */ }
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export function useChoice(groupId: string): Choice | null {
  const stored = useSyncExternalStore(subscribe, () => read(groupId));
  try { return stored ? JSON.parse(stored) as Choice : null; } catch { return null; }
}
