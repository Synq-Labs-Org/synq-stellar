/**
 * A group's colour. It follows what the group holds: what its maker said when making it, until the set-up on the ledger
 * is read, which then counts. A group for which neither is known keeps the colour that comes from its id.
 */
import { useSyncExternalStore } from "react";
import { orbLook, type OrbLook } from "../ui/Orb.tsx";
import type { Mode } from "./asset-groups.ts";

export const MODE_LOOK: Record<Mode, OrbLook> = { USDC_ONLY: "abyss", XLM_ONLY: "silver", MIXED: "violet", EURC_ONLY: "sea" };
const KEY = "sync.group-modes";

const said = new Map<string, Mode>();
const listeners = new Set<() => void>();
const changed = (): void => { for (const listener of listeners) listener(); };

/** What was read from the ledger's set-up, kept for this tab so that a reload does not change colour and back. */
const setUp = (): Record<string, Mode> => {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Record<string, Mode>; } catch { return {}; }
};

export function rememberGroups(groups: readonly { id: string; holds?: Mode | null | undefined }[]): void {
  let news = false;
  for (const { id, holds } of groups) {
    if (holds && said.get(id) !== holds) { said.set(id, holds); news = true; }
  }
  if (news) changed();
}

export function knowSetUpMode(groupId: string, mode: Mode): void {
  const known = setUp();
  if (known[groupId] === mode) return;
  try { sessionStorage.setItem(KEY, JSON.stringify({ ...known, [groupId]: mode })); } catch { /* this visit only */ }
  changed();
}

export const groupMode = (groupId: string): Mode | null => setUp()[groupId] ?? said.get(groupId) ?? null;
export const groupLook = (groupId: string): OrbLook => {
  const mode = groupMode(groupId);
  return mode && MODE_LOOK[mode] ? MODE_LOOK[mode] : orbLook(groupId);
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const useGroupLook = (groupId: string): OrbLook => useSyncExternalStore(subscribe, () => groupLook(groupId));
export const useGroupMode = (groupId: string): Mode | null => useSyncExternalStore(subscribe, () => groupMode(groupId));
