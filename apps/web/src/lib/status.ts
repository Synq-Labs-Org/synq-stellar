/** The five states a member can be shown. Only `confirmed` means done. */
import type { FundingStatus, Transaction } from "@sync-stellar/schemas";

export type Status = "pending" | "submitted" | "confirmed" | "failed" | "unknown";

export const STATUS_LABEL: Record<Status, string> = {
  pending: "Pending", submitted: "Submitted", confirmed: "Confirmed", failed: "Failed", unknown: "Unknown",
};

export function transactionStatus(tx: Transaction): Status {
  switch (tx.finality) {
    case "CONFIRMED": return "confirmed";
    case "FAILED": return "failed";
    case "UNKNOWN": return "unknown";
    case "PENDING": return tx.state === "SUBMITTED" ? "submitted" : "pending";
  }
}

export const TRANSACTION_DETAIL: Record<Transaction["state"], string> = {
  PROPOSED: "Proposed, nothing sent",
  VALIDATED: "Validated, nothing sent",
  RESERVED: "Reserved, nothing sent",
  SIMULATED: "Simulated, nothing sent",
  SIGNED_PERSISTED: "Signed and stored, not yet accepted by the network",
  SUBMITTED: "Sent to the network, not yet in a ledger",
  CONFIRMED: "Included in a ledger",
  RECONCILED: "Included in a ledger and matched to its effect",
  REJECTED: "Rejected before inclusion",
  FAILED: "Failed on the network",
  UNKNOWN: "Outcome not known yet. It is being resolved by hash; do not send it again.",
};

/** Execution codes written only once the ledger showed that the transaction expired without taking effect. */
export const NEVER_INCLUDED: ReadonlySet<string> = new Set(["EXPIRED_NOT_INCLUDED", "EXPIRED_UNSENT", "EXPIRED_NONCE_UNUSED"]);
export const EXPIRED_DETAIL = "It expired before the network included it. Nothing was sent through and no money moved.";

const FUNDING_TEXT: Record<string, [Status, string]> = {
  CREATED: ["pending", "Intent created, no transfer seen"],
  READY: ["pending", "Ready for your transfer, none seen"],
  SOURCE_SUBMITTED: ["submitted", "Source transfer sent"],
  SOURCE_CONFIRMED: ["submitted", "Source transfer in a ledger, shares not credited"],
  ATTESTING: ["submitted", "Waiting for attestation"],
  ATTESTED: ["submitted", "Attested, not yet minted on Stellar"],
  DEST_SUBMITTED: ["submitted", "Stellar transaction sent"],
  DEST_CONFIRMED: ["submitted", "Arrived on Stellar, shares not credited"],
};

export function fundingStatus(funding: FundingStatus): { status: Status; detail: string } {
  if (funding.funded) return { status: "confirmed", detail: "Shares credited" };
  const flags: readonly string[] = funding.flags;
  if (flags.includes("FAILED_PRE_BURN")) return { status: "failed", detail: "Failed before anything left the source account" };
  if (flags.includes("QUARANTINED")) return { status: "unknown", detail: "Held for review: not attributed to a member, shares not credited" };
  if (flags.includes("EXPIRED_POST_BURN")) return { status: "unknown", detail: "Expired after funds left the source. Recovery needed; do not send again." };
  if (flags.includes("UNKNOWN")) return { status: "unknown", detail: "Outcome not known yet. Do not send again." };
  const [status, detail] = FUNDING_TEXT[funding.state]!;
  return { status, detail };
}
