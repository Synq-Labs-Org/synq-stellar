/**
 * Where one's own leaving of a group stands, kept outside the page: the live stream may close the group's page before the
 * server's answer to the request has arrived, and the page must still say the right thing.
 */
import { useSyncExternalStore } from "react";

export type Departure = "sending" | "unknown" | "left";

const state = new Map<string, Departure>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function depart(groupId: string, to: Departure | null): void {
  if (to === null) state.delete(groupId);
  else state.set(groupId, to);
  for (const listener of listeners) listener();
}
export const departureOf = (groupId: string): Departure | null => state.get(groupId) ?? null;
export const useDeparture = (groupId: string): Departure | null => useSyncExternalStore(subscribe, () => departureOf(groupId));
