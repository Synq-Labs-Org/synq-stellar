/**
 * Signed operations sent from this browser tab, so that their state stays visible after the review is closed.
 * Ids and states only, in sessionStorage, cleared on sign out or when another account signs in. No signature is stored.
 */
import { useSyncExternalStore } from "react";
import type { OperationKind, SubmitSignatureRequest, Transaction } from "@sync-stellar/schemas";

export interface TrackedOperation {
  operationId: string;
  groupId: string;
  kind: OperationKind;
  /** The mandate hash for an approval, so that a second signature is not offered blindly. */
  subject: string | null;
  executionId: string | null;
  /** Null while the server has given no answer about it. */
  transaction: Transaction | null;
  at: string;
}

const KEY = "sync.operations";
const load = (): TrackedOperation[] => {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as TrackedOperation[]; } catch { return []; }
};
let current: TrackedOperation[] | null = null;
const listeners = new Set<() => void>();
const read = (): TrackedOperation[] => (current ??= load());
function write(next: TrackedOperation[]): void {
  current = next;
  try { sessionStorage.setItem(KEY, JSON.stringify(next)); } catch { /* memory only */ }
  for (const listener of listeners) listener();
}

export function track(operation: TrackedOperation): void {
  write([operation, ...read().filter((o) => o.operationId !== operation.operationId)].slice(0, 50));
}
export function untrack(operationId: string): void {
  write(read().filter((o) => o.operationId !== operationId));
}
export const readTracked = (operationId: string): TrackedOperation | null => read().find((o) => o.operationId === operationId) ?? null;
/** What was signed and has no answer yet, to be asked again as it is. In memory only: no signature is stored. */
/** `expiresAt`: after it the server sends nothing for this request any more. */
export interface SignedRequest { body: SubmitSignatureRequest; key: string; expiresAt: string }
const signed = new Map<string, SignedRequest>();
export const holdSigned = (operationId: string, request: SignedRequest): void => { signed.set(operationId, request); };
export const heldSigned = (operationId: string) => signed.get(operationId) ?? null;
export const dropSigned = (operationId: string): void => { signed.delete(operationId); };

const OWNER = "sync.operations.owner";
/**
 * Called with whoever is signed in, before anything of theirs is shown. A lost session keeps the list and the held
 * signatures for the same account to come back to; another account finds neither.
 */
export function operationsBelongTo(userId: string): void {
  try {
    const was = sessionStorage.getItem(OWNER);
    if (was !== null && was !== userId) clearOperations();
    sessionStorage.setItem(OWNER, userId);
  } catch { clearOperations(); }
}

/** Set when a review was closed with the passkey prompt still up, so the page behind it can say that nothing was sent. */
let closedUnsigned = false;
export function noteClosedUnsigned(closed: boolean): void {
  closedUnsigned = closed;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const useClosedUnsigned = (): boolean => useSyncExternalStore(subscribe, () => closedUnsigned);

export function clearOperations(): void {
  closedUnsigned = false;
  signed.clear();
  write([]);
}
export const unresolved = (o: TrackedOperation): boolean =>
  o.transaction === null || o.transaction.finality === "PENDING" || o.transaction.finality === "UNKNOWN";

export function useOperations(groupId: string): TrackedOperation[] {
  const all = useSyncExternalStore(subscribe, read);
  return all.filter((o) => o.groupId === groupId);
}
