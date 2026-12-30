/** The states of a payment intent. The database enforces the same edges (migration 0020). */
export const INTENT_STATES = [
  "DRAFT", "QUOTED", "AWAITING_SIGNATURE", "SIGNED", "SUBMITTED", "CONFIRMED", "FAILED", "EXPIRED", "CANCELLED", "UNKNOWN",
] as const;
export type IntentState = (typeof INTENT_STATES)[number];

/**
 * Once an approval has been asked for, an entry of it may be signed and in anybody's hands until its last ledger, and a
 * failed transaction does not use it up. So CANCELLED, FAILED and EXPIRED are not for good until the ledger has passed
 * that one with no router receipt (`closed_at`): until then what the ledger shows wins.
 */
export const INTENT_TRANSITIONS: Record<IntentState, readonly IntentState[]> = {
  DRAFT: ["QUOTED", "EXPIRED", "CANCELLED"],
  QUOTED: ["AWAITING_SIGNATURE", "EXPIRED", "CANCELLED"],
  AWAITING_SIGNATURE: ["SIGNED", "EXPIRED", "CANCELLED", "CONFIRMED", "UNKNOWN"],
  // Once signed it cannot be cancelled: it ends by failing, expiring or being sent.
  SIGNED: ["SUBMITTED", "FAILED", "EXPIRED", "CONFIRMED", "UNKNOWN"],
  SUBMITTED: ["CONFIRMED", "FAILED", "EXPIRED", "UNKNOWN"],
  UNKNOWN: ["CONFIRMED", "FAILED", "EXPIRED"],
  CONFIRMED: [],
  FAILED: ["CONFIRMED", "UNKNOWN"],
  EXPIRED: ["CONFIRMED", "UNKNOWN"],
  CANCELLED: ["CONFIRMED", "UNKNOWN"],
};

/** The payment is over as far as this application sends it. It may still turn out to have happened until closed. */
export const isEnded = (state: IntentState): boolean => ["CONFIRMED", "FAILED", "EXPIRED", "CANCELLED"].includes(state);
