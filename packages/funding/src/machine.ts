/** Chapter 15 state machine. Pure: state only moves forward, so duplicates and late observations change nothing. */
import { Refusal } from "@sync-stellar/domain";
import type { DepositIntent } from "./intent.ts";

export const STATES = ["CREATED", "READY", "SOURCE_SUBMITTED", "SOURCE_CONFIRMED", "ATTESTING", "ATTESTED", "DEST_SUBMITTED", "DEST_CONFIRMED", "CREDITED"] as const;
export type State = (typeof STATES)[number];
export type Flag = "QUARANTINED" | "FAILED_PRE_BURN" | "EXPIRED_POST_BURN" | "UNKNOWN";

export interface Credit { readonly txHash: string; readonly atoms: bigint; readonly shares: bigint; readonly ledger: number }

/** Durable facts gathered along the way. Strings only, so it round-trips through jsonb. */
export interface Progress {
  /** Set once a burn was handed to a wallet; calldata is not handed out again. */
  burnIssuedAt?: number;
  /** Bytes persisted before the first broadcast; only these are ever re-broadcast. */
  signedBurn?: string;
  sourceTx?: string;
  sourceMessage?: string;
  nonce?: string;
  messageHash?: string;
  message?: string;
  attestation?: string;
  mintAttempt?: number;
  attestationRefetches?: number;
  destinationTx?: string;
  referenceTx?: string;
  depositTx?: string;
  finalizeAttempt?: number;
  /** The number of the next `recover` send's key. */
  recoverAttempt?: number;
  /** Sends that reached a ledger, or may have: those count against the limit. */
  recoverSpent?: number;
  /** Tries in a row that returned nothing, and the Unix second before which the next is not made. */
  recoverFailures?: number;
  recoverNotBefore?: number;
  /** Set while money waits at the receiver with the limit used up. */
  recoveryStuckAt?: number;
  /** When the receiver is next to be looked at; present while money may be left there. */
  recoverDueAt?: number;
  recoveredTx?: string;
  recoveredAtoms?: string;
}

export interface Deposit {
  readonly intent: DepositIntent;
  readonly state: State;
  readonly flags: readonly Flag[];
  readonly progress: Progress;
  readonly credit: Credit | null;
}

export const rank = (s: State) => STATES.indexOf(s);

export function advance(d: Deposit, to: State): Deposit {
  // CREDITED is reachable only through applyCredit, which carries the proof.
  if (to === "CREDITED") throw new Refusal("CREDIT_REQUIRES_VAULT_EVENT");
  return rank(to) > rank(d.state) ? { ...d, state: to } : d;
}

export function withFlag(d: Deposit, flag: Flag): Deposit {
  return d.flags.includes(flag) ? d : { ...d, flags: [...d.flags, flag] };
}

export function withoutFlag(d: Deposit, flag: Flag): Deposit {
  return d.flags.includes(flag) ? { ...d, flags: d.flags.filter((f) => f !== flag) } : d;
}

export const patch = (d: Deposit, progress: Progress): Deposit => ({ ...d, progress: { ...d.progress, ...progress } });

export type CreditOutcome = "CREDITED" | "DUPLICATE" | "CONFLICT";

/** At most one credit per intent. A second, different one is reported, never added. */
export function applyCredit(d: Deposit, credit: Credit): { deposit: Deposit; outcome: CreditOutcome } {
  if (d.credit) return { deposit: d, outcome: d.credit.txHash === credit.txHash ? "DUPLICATE" : "CONFLICT" };
  if (credit.atoms <= 0n || credit.atoms > d.intent.amount || credit.shares <= 0n || credit.shares < d.intent.minShares) {
    throw new Refusal("CREDIT_OUT_OF_BOUNDS", { intent: d.intent.id });
  }
  return { deposit: { ...withoutFlag(d, "UNKNOWN"), state: "CREDITED", credit }, outcome: "CREDITED" };
}
