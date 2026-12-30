import { z } from "zod";
import { Refusal } from "@sync-stellar/domain";

export type MandateState = "DRAFT" | "PROPOSED" | "AWAITING_APPROVAL" | "APPROVED" | "ACTIVE" | "REJECTED" | "EXPIRED" | "SUPERSEDED" | "PAUSED";

export interface MandateRecord {
  readonly version: number;
  readonly hash: string;
  readonly state: MandateState;
  /** Unix seconds. */
  readonly approvalDeadline: bigint;
  readonly expiresAt: bigint;
  /** Pinned by the confirmed proposal; empty before it. */
  readonly voters: readonly string[];
  readonly approvals: readonly string[];
  readonly agentRevoked: boolean;
  /** Set once by the confirmed activation and never cleared. */
  readonly activationTxHash: string | null;
  /** Membership changed while the on-chain round was open: the server should propose a new version. */
  readonly restartRequired: boolean;
}

/**
 * Something the caller read from a confirmed, successful transaction of the mandate contract. This module cannot check
 * the chain: passing unconfirmed data here is a caller bug.
 */
export interface Confirmation {
  readonly txHash: string;
  readonly ledger: number;
  /** Unix seconds. */
  readonly closeTime: bigint;
  readonly version: number;
  readonly hash: string;
}

export type ChainFact = Confirmation & (
  | { readonly type: "PROPOSAL_CONFIRMED"; readonly voters: readonly string[] }
  | { readonly type: "APPROVAL_CONFIRMED"; readonly member: string }
  | { readonly type: "ACTIVATION_CONFIRMED" }
  | { readonly type: "PAUSE_CONFIRMED" }
  | { readonly type: "AGENT_REVOCATION_CONFIRMED" }
  /** `version` and `hash` are those of the newer mandate. */
  | { readonly type: "NEWER_PROPOSAL_CONFIRMED" | "NEWER_ACTIVATION_CONFIRMED" }
);

/** Off-chain events. None of them can add an approval or activate anything. */
export type LocalEvent =
  | { readonly type: "SUBMIT"; readonly version: number; readonly hash: string }
  | { readonly type: "REJECT"; readonly version: number; readonly hash: string }
  | { readonly type: "CLOCK"; readonly now: bigint }
  | { readonly type: "MEMBERS_CHANGED" };

const confirmationSchema = z.object({
  txHash: z.string().regex(/^[0-9a-f]{64}$/),
  ledger: z.number().int().positive(),
  closeTime: z.bigint().positive(),
  version: z.number().int().positive(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});

export function draftMandate(input: { version: number; hash: string; approvalDeadline: bigint; expiresAt: bigint }): MandateRecord {
  return {
    version: input.version, hash: input.hash, state: "DRAFT", approvalDeadline: input.approvalDeadline, expiresAt: input.expiresAt,
    voters: [], approvals: [], agentRevoked: false, activationTxHash: null, restartRequired: false,
  };
}

const refuse = (code: string, record: MandateRecord): Refusal => new Refusal(code, { state: record.state });

function requireExact(record: MandateRecord, version: number, hash: string): void {
  if (version !== record.version) throw refuse("STALE_VERSION", record);
  if (hash !== record.hash) throw refuse("HASH_MISMATCH", record);
}

const move = (record: MandateRecord, state: MandateState, from: readonly MandateState[]): MandateRecord => {
  if (!from.includes(record.state)) throw refuse("TRANSITION_REFUSED", record);
  return { ...record, state };
};

const OPEN: readonly MandateState[] = ["DRAFT", "PROPOSED", "AWAITING_APPROVAL", "APPROVED"];

export function applyLocalEvent(record: MandateRecord, event: LocalEvent): MandateRecord {
  switch (event.type) {
    case "SUBMIT":
      requireExact(record, event.version, event.hash);
      return move(record, "PROPOSED", ["DRAFT"]);
    case "REJECT":
      requireExact(record, event.version, event.hash);
      return move(record, "REJECTED", ["DRAFT", "PROPOSED", "AWAITING_APPROVAL"]);
    case "CLOCK": {
      const lapsed = OPEN.includes(record.state)
        ? event.now >= record.approvalDeadline
        : (record.state === "ACTIVE" || record.state === "PAUSED") && event.now >= record.expiresAt;
      return lapsed ? { ...record, state: "EXPIRED" } : record;
    }
    case "MEMBERS_CHANGED":
      if (record.state === "DRAFT") return { ...record, state: "SUPERSEDED" };
      return OPEN.includes(record.state) ? { ...record, restartRequired: true } : record;
  }
}

/** Replaying a fact that already took effect returns the record unchanged. */
export function applyChainFact(record: MandateRecord, fact: ChainFact): MandateRecord {
  if (!confirmationSchema.safeParse(fact).success) throw refuse("CONFIRMATION_INVALID", record);

  if (fact.type === "NEWER_PROPOSAL_CONFIRMED" || fact.type === "NEWER_ACTIVATION_CONFIRMED") {
    if (fact.version <= record.version) throw refuse("STALE_VERSION", record);
    // A newer proposal replaces the open one; only a newer activation replaces the mandate in force.
    const replaces = fact.type === "NEWER_ACTIVATION_CONFIRMED" ? [...OPEN, "ACTIVE", "PAUSED"] as const : OPEN;
    return replaces.includes(record.state) ? { ...record, state: "SUPERSEDED" } : record;
  }
  requireExact(record, fact.version, fact.hash);
  // A local clock may run ahead of the ledger, so an in-time fact is still accepted on a round it marked EXPIRED.
  const lapsedRound = record.state === "EXPIRED" && record.activationTxHash === null;
  const late = fact.closeTime >= record.approvalDeadline;

  switch (fact.type) {
    case "PROPOSAL_CONFIRMED": {
      if (record.voters.length > 0) return record;
      if (late) throw refuse("APPROVAL_EXPIRED", record);
      if (fact.voters.length === 0 || new Set(fact.voters).size !== fact.voters.length) throw refuse("VOTERS_INVALID", record);
      const next = lapsedRound ? record : move(record, "AWAITING_APPROVAL", ["DRAFT", "PROPOSED"]);
      return { ...next, voters: [...fact.voters] };
    }
    case "APPROVAL_CONFIRMED": {
      if (record.approvals.includes(fact.member)) return record;
      if (late) throw refuse("APPROVAL_EXPIRED", record);
      if (record.state !== "AWAITING_APPROVAL" && !lapsedRound) throw refuse("TRANSITION_REFUSED", record);
      if (!record.voters.includes(fact.member)) throw refuse("NOT_A_VOTER", record);
      const approvals = [...record.approvals, fact.member];
      const complete = record.voters.every((v) => approvals.includes(v));
      return { ...record, approvals, state: complete && !lapsedRound ? "APPROVED" : record.state };
    }
    case "ACTIVATION_CONFIRMED": {
      if (record.activationTxHash !== null) return record;
      if (late) throw refuse("APPROVAL_EXPIRED", record);
      const complete = record.voters.length > 0 && record.voters.every((v) => record.approvals.includes(v));
      if (!complete || (record.state !== "APPROVED" && !lapsedRound)) throw refuse("TRANSITION_REFUSED", record);
      return { ...record, state: "ACTIVE", activationTxHash: fact.txHash, restartRequired: false };
    }
    case "PAUSE_CONFIRMED":
      if (record.state === "PAUSED") return record;
      return move(record, "PAUSED", ["ACTIVE"]);
    case "AGENT_REVOCATION_CONFIRMED":
      if (record.state !== "ACTIVE" && record.state !== "PAUSED") throw refuse("TRANSITION_REFUSED", record);
      return { ...record, agentRevoked: true };
  }
}
