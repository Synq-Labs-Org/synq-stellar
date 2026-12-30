/**
 * Claim and credit rules for arriving USDC: each message is claimed once and credited once, whoever
 * submits it; the submitter never chooses recipient, amount or recovery. Pure and deterministic so the
 * funding service can run it under the database's unique constraints (migration text in docs/BRIDGE_ARRIVALS.md).
 */
import { StrKey } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { arrivalClaimKey, type ArrivalKind } from "./arrivals.ts";

const HEX32 = /^[0-9a-f]{64}$/;

export type ArrivalClaimState = "CLAIMED" | "RECOVERY_REQUIRED" | "CREDITED";

export interface ArrivalClaimRecord {
  readonly key: string;
  readonly sourceDomain: number;
  readonly nonce: string;
  readonly messageHash: string;
  readonly sourceTx: string;
  readonly claimId: string;
  readonly kind: ArrivalKind;
  readonly recipient: string;
  readonly amountAtoms: bigint;
  readonly recovery: string;
  readonly state: ArrivalClaimState;
  readonly reason: string | null;
  readonly claimedBy: string | null;
}

export interface ArrivalCreditRecord {
  readonly key: string;
  readonly messageHash: string;
  readonly claimId: string;
  readonly recipient: string;
  readonly atoms: bigint;
  readonly txHash: string;
  readonly submittedBy: string | null;
}

export interface ArrivalLedger {
  readonly claims: Readonly<Record<string, ArrivalClaimRecord>>;
  readonly credits: Readonly<Record<string, ArrivalCreditRecord>>;
}

export const EMPTY_ARRIVAL_LEDGER: ArrivalLedger = Object.freeze({ claims: Object.freeze({}), credits: Object.freeze({}) });

export interface ArrivalClaimCandidate {
  readonly sourceDomain: number;
  readonly nonce: string;
  readonly messageHash: string;
  readonly sourceTx: string;
  readonly claimId: string;
  readonly kind: ArrivalKind;
  readonly recipient: string;
  readonly expectedRecipient: string;
  /** Actual verified net atoms received (gross minus executed fee); for an invoice exact, for a person at least the floor. */
  readonly amountAtoms: bigint;
  /** Invoice amount, or the personal minimum after the approved fee cap. */
  readonly expectedAmountAtoms: bigint;
  /** Fixed at intent/invoice issue; the only address recovery ever pays. */
  readonly recovery: string;
  /** Whether the invoice or personal claim can still be paid now. */
  readonly claimable: boolean;
  readonly payableReason?: string;
  readonly expiresAt?: number;
  readonly now?: number;
  /** Audit only; never affects the decision or any destination. */
  readonly submittedBy?: string;
}

export type ArrivalClaimOutcome =
  | { readonly action: "CLAIMED"; readonly ledger: ArrivalLedger; readonly claim: ArrivalClaimRecord }
  | { readonly action: "DUPLICATE"; readonly ledger: ArrivalLedger; readonly claim: ArrivalClaimRecord }
  | { readonly action: "RECOVERY"; readonly ledger: ArrivalLedger; readonly claim: ArrivalClaimRecord; readonly recovery: string; readonly reason: string }
  | { readonly action: "REFUSED"; readonly ledger: ArrivalLedger; readonly reason: string };

function refuse(reason: string, ledger: ArrivalLedger): ArrivalClaimOutcome {
  return { action: "REFUSED", ledger, reason };
}

function validAddress(address: string): boolean {
  return StrKey.isValidEd25519PublicKey(address) || StrKey.isValidMed25519PublicKey(address) || StrKey.isValidContract(address);
}

function assertCandidate(c: ArrivalClaimCandidate): void {
  if (!Number.isInteger(c.sourceDomain) || c.sourceDomain < 0 || c.sourceDomain > 0xffffffff) throw new Refusal("CCTP_BAD_DOMAIN", { sourceDomain: "sourceDomain" });
  if (!HEX32.test(c.nonce)) throw new Refusal("CCTP_BAD_NONCE", { field: "nonce" });
  if (!HEX32.test(c.messageHash)) throw new Refusal("CCTP_BAD_MESSAGE", { field: "messageHash" });
  if (!HEX32.test(c.claimId)) throw new Refusal("CCTP_BAD_CLAIM_ID", { field: "claimId" });
  if (c.kind !== "PERSONAL" && c.kind !== "INVOICE" && c.kind !== "GROUP") throw new Refusal("CCTP_BAD_RECIPIENT_KIND", { field: "kind" });
  if (typeof c.sourceTx !== "string" || c.sourceTx.length === 0) throw new Refusal("CCTP_BAD_TX_HASH", { field: "sourceTx" });
  if (c.amountAtoms <= 0n || c.expectedAmountAtoms <= 0n) throw new Refusal("ZERO_AMOUNT", { field: "amountAtoms" });
}

function putClaim(ledger: ArrivalLedger, claim: ArrivalClaimRecord): ArrivalLedger {
  return Object.freeze({ claims: Object.freeze({ ...ledger.claims, [claim.key]: claim }), credits: ledger.credits });
}

/** First writer claims a message; a repeat is a duplicate; any other message for the same claim is recovery. */
export function claimArrival(ledger: ArrivalLedger, c: ArrivalClaimCandidate): ArrivalClaimOutcome {
  assertCandidate(c);
  const key = arrivalClaimKey(c.sourceDomain, c.nonce);
  if (!validAddress(c.recovery)) return refuse("BAD_RECOVERY", ledger);
  if (!/^0x[0-9a-fA-F]{64}$/.test(c.sourceTx)) return refuse("BAD_SOURCE_TX", ledger);

  const existing = ledger.claims[key];
  if (existing) {
    if (existing.messageHash === c.messageHash) return { action: "DUPLICATE", ledger, claim: existing };
    return refuse("NONCE_ALREADY_CLAIMED", ledger);
  }
  const sameMessage = Object.values(ledger.claims).find((claim) => claim.messageHash === c.messageHash);
  if (sameMessage) return refuse("MESSAGE_ALREADY_CLAIMED", ledger);

  if (c.recipient !== c.expectedRecipient) return refuse("WRONG_RECIPIENT", ledger);
  if (c.amountAtoms < c.expectedAmountAtoms) return refuse("WRONG_AMOUNT", ledger);
  if (c.kind === "INVOICE" && c.amountAtoms !== c.expectedAmountAtoms) return refuse("WRONG_AMOUNT", ledger);

  const submittedBy = c.submittedBy ?? null;
  const record = (state: ArrivalClaimState, reason: string | null): ArrivalClaimRecord => Object.freeze({
    key, sourceDomain: c.sourceDomain, nonce: c.nonce, messageHash: c.messageHash, sourceTx: c.sourceTx.toLowerCase(),
    claimId: c.claimId, kind: c.kind, recipient: c.recipient, amountAtoms: c.amountAtoms, recovery: c.recovery,
    state, reason, claimedBy: submittedBy,
  });

  const priorForClaim = Object.values(ledger.claims).find((claim) => claim.claimId === c.claimId)
    ?? (Object.values(ledger.credits).some((credit) => credit.claimId === c.claimId) ? null : undefined);
  if (priorForClaim !== undefined) {
    const reason = priorForClaim === null ? "CLAIM_ALREADY_CREDITED" : "CLAIM_ALREADY_CLAIMED";
    const recoveryClaim = record("RECOVERY_REQUIRED", reason);
    return { action: "RECOVERY", ledger: putClaim(ledger, recoveryClaim), claim: recoveryClaim, recovery: c.recovery, reason };
  }
  if (!c.claimable) {
    const reason = `CLAIM_NOT_PAYABLE:${c.payableReason ?? "UNKNOWN"}`;
    const recoveryClaim = record("RECOVERY_REQUIRED", reason);
    return { action: "RECOVERY", ledger: putClaim(ledger, recoveryClaim), claim: recoveryClaim, recovery: c.recovery, reason };
  }
  if (c.expiresAt !== undefined && c.now !== undefined && c.now >= c.expiresAt) {
    const reason = "CLAIM_EXPIRED";
    const recoveryClaim = record("RECOVERY_REQUIRED", reason);
    return { action: "RECOVERY", ledger: putClaim(ledger, recoveryClaim), claim: recoveryClaim, recovery: c.recovery, reason };
  }
  const claim = record("CLAIMED", null);
  return { action: "CLAIMED", ledger: putClaim(ledger, claim), claim };
}

export interface ArrivalCreditCandidate {
  readonly sourceDomain: number;
  readonly nonce: string;
  readonly messageHash: string;
  readonly claimId: string;
  readonly recipient: string;
  readonly atoms: bigint;
  readonly txHash: string;
  /** Audit only; never affects the decision. */
  readonly submittedBy?: string;
}

export type ArrivalCreditOutcome =
  | { readonly action: "CREDITED"; readonly ledger: ArrivalLedger; readonly credit: ArrivalCreditRecord }
  | { readonly action: "DUPLICATE"; readonly ledger: ArrivalLedger; readonly credit: ArrivalCreditRecord }
  | { readonly action: "REFUSED"; readonly ledger: ArrivalLedger; readonly reason: string };

/** Credits exactly once per message and once per claim binding, only from a payability-verified claim. */
export function creditArrival(ledger: ArrivalLedger, c: ArrivalCreditCandidate): ArrivalCreditOutcome {
  if (!Number.isInteger(c.sourceDomain) || c.sourceDomain < 0 || c.sourceDomain > 0xffffffff) throw new Refusal("CCTP_BAD_DOMAIN", { field: "sourceDomain" });
  if (!HEX32.test(c.nonce)) throw new Refusal("CCTP_BAD_NONCE", { field: "nonce" });
  if (!HEX32.test(c.messageHash)) throw new Refusal("CCTP_BAD_MESSAGE", { field: "messageHash" });
  if (!HEX32.test(c.claimId)) throw new Refusal("CCTP_BAD_CLAIM_ID", { field: "claimId" });
  if (c.atoms <= 0n) throw new Refusal("ZERO_AMOUNT", { field: "atoms" });
  if (!HEX32.test(c.txHash)) throw new Refusal("CCTP_BAD_TX_HASH", { field: "txHash" });
  const key = arrivalClaimKey(c.sourceDomain, c.nonce);
  const claim = ledger.claims[key];
  if (!claim) return { action: "REFUSED", ledger, reason: "UNCLAIMED" };
  if (claim.messageHash !== c.messageHash) return { action: "REFUSED", ledger, reason: "MESSAGE_MISMATCH" };
  if (claim.claimId !== c.claimId) return { action: "REFUSED", ledger, reason: "CLAIM_MISMATCH" };
  if (claim.recipient !== c.recipient) return { action: "REFUSED", ledger, reason: "WRONG_RECIPIENT" };
  if (claim.amountAtoms !== c.atoms) return { action: "REFUSED", ledger, reason: "WRONG_AMOUNT" };
  if (claim.state === "RECOVERY_REQUIRED") return { action: "REFUSED", ledger, reason: "RECOVERY_ONLY" };

  const existing = ledger.credits[key];
  if (existing) {
    if (existing.messageHash === c.messageHash && existing.txHash === c.txHash && existing.atoms === c.atoms) {
      return { action: "DUPLICATE", ledger, credit: existing };
    }
    return { action: "REFUSED", ledger, reason: "CREDIT_CONFLICT" };
  }
  const otherClaimCredit = Object.values(ledger.credits).find((credit) => credit.claimId === c.claimId || credit.messageHash === c.messageHash);
  if (otherClaimCredit) return { action: "REFUSED", ledger, reason: "CLAIM_ALREADY_CREDITED" };
  if (claim.state === "CREDITED") return { action: "REFUSED", ledger, reason: "CLAIM_ALREADY_CREDITED" };

  const credit: ArrivalCreditRecord = Object.freeze({
    key, messageHash: c.messageHash, claimId: c.claimId, recipient: c.recipient, atoms: c.atoms,
    txHash: c.txHash, submittedBy: c.submittedBy ?? null,
  });
  const creditedClaim = Object.freeze({ ...claim, state: "CREDITED" as const });
  const next: ArrivalLedger = Object.freeze({
    claims: Object.freeze({ ...ledger.claims, [key]: creditedClaim }),
    credits: Object.freeze({ ...ledger.credits, [key]: credit }),
  });
  return { action: "CREDITED", ledger: next, credit };
}

/** The only address recovery may pay; fixed when the claim was made. */
export function recoveryClaimant(claim: ArrivalClaimRecord): string | null {
  return claim.state === "RECOVERY_REQUIRED" ? claim.recovery : null;
}
