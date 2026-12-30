/** Execution state machine of bible chapter 28. The names match the `executions.state` check constraint. */
export type ExecutionState =
  | "PROPOSED" | "VALIDATED" | "RESERVED" | "SIMULATED" | "SIGNED_PERSISTED" | "SUBMITTED"
  | "CONFIRMED" | "RECONCILED" | "REJECTED" | "FAILED" | "UNKNOWN";

export const TRANSITIONS: Record<ExecutionState, readonly ExecutionState[]> = {
  PROPOSED: ["VALIDATED", "REJECTED"],
  VALIDATED: ["RESERVED", "REJECTED"],
  RESERVED: ["SIMULATED", "REJECTED"],
  SIMULATED: ["SIMULATED", "SIGNED_PERSISTED", "REJECTED"],
  SIGNED_PERSISTED: ["SUBMITTED", "FAILED"],
  // SUBMITTED to SUBMITTED replaces bytes the ledger has failed for their footprint with the one second send.
  SUBMITTED: ["SUBMITTED", "CONFIRMED", "FAILED", "UNKNOWN"],
  UNKNOWN: ["CONFIRMED", "FAILED"],
  CONFIRMED: ["CONFIRMED", "RECONCILED"],
  RECONCILED: [],
  REJECTED: [],
  FAILED: [],
};

export interface QuotaScope {
  readonly kind: "SESSION" | "ACCOUNT" | "GLOBAL";
  readonly id: string;
  readonly maxStroops: bigint;
  readonly maxOperations: number;
}

export interface Reservation {
  readonly scopes: readonly QuotaScope[];
  /** Tried, all or nothing, when any of `scopes` has no room. */
  readonly overflow?: readonly QuotaScope[];
  readonly feeStroops: bigint;
  /**
   * Refused if `source`'s balance, less every open reservation of it and this one, would be under the minimum, or the
   * balance is null (not read). With `primaryOnly`, `overflow` is not held to it and takes what the floor refuses.
   */
  readonly floor?: { readonly source: string; readonly balanceStroops: bigint | null; readonly minimumStroops: bigint; readonly primaryOnly?: boolean };
}

export interface ExecutionRecord {
  readonly id: string;
  readonly actionKey: string;
  readonly kind: string;
  readonly state: ExecutionState;
  readonly version: number;
  readonly attempts: number;
  readonly txHash: string | null;
  readonly signedXdr: string | null;
  /** Unix seconds: the envelope's maxTime. */
  readonly validUntil: number | null;
  readonly expected: Record<string, unknown>;
  readonly effect: Record<string, unknown> | null;
  readonly denialCode: string | null;
}

export interface TransitionPatch {
  txHash?: string;
  signedXdr?: string;
  validUntil?: number;
  effect?: Record<string, unknown>;
  denialCode?: string | null;
  attempt?: boolean;
  /** Sponsor quota to reserve in the same database transaction. */
  reservation?: Reservation;
}

export interface ExecutionStore {
  /** Inserts a PROPOSED row, or returns the row that already owns `actionKey`. */
  open(input: { actionKey: string; kind: string; expected: Record<string, unknown>; groupId?: string; planId?: string }): Promise<ExecutionRecord>;
  get(id: string): Promise<ExecutionRecord>;
  /** Compare-and-swap on version. Throws Refusal STALE_EXECUTION or ILLEGAL_TRANSITION. Settles any reservation. */
  transition(id: string, fromVersion: number, to: ExecutionState, patch?: TransitionPatch): Promise<ExecutionRecord>;
  /** SIGNED_PERSISTED, SUBMITTED or UNKNOWN rows whose transaction source is `source`: each holds its sequence number. */
  listUnresolved(source: string): Promise<ExecutionRecord[]>;
  /** Holds the only sequence lane for `source` while `fn` runs. */
  withLane<T>(source: string, fn: () => Promise<T>): Promise<T>;
}

/**
 * What a transition means for a sponsor reservation; the caller applies it at most once. UNKNOWN keeps the reservation,
 * and so does a fee not yet known (`null`): a transaction that reached the ledger was charged, so the whole reservation
 * stays counted until its receipt says how much. The operation count is released only when nothing was ever sent.
 */
export function settlementFor(from: ExecutionState, to: ExecutionState, feeCharged: bigint | null): { actualStroops: bigint; releaseOperation: boolean } | null {
  if (to === "REJECTED") return { actualStroops: 0n, releaseOperation: true };
  if (feeCharged === null) return null;
  if (to === "FAILED") return { actualStroops: feeCharged, releaseOperation: from === "SIGNED_PERSISTED" };
  if (to === "CONFIRMED" || to === "RECONCILED") return { actualStroops: feeCharged, releaseOperation: false };
  return null;
}
