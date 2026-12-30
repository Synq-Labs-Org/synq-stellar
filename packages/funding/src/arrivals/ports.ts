/** Ports for the arrival funding service: database, chain reads/actions and the pair gate. */
import type { ChainEvent } from "@sync-stellar/chain-stellar";
import type {
  ArrivalRecipient, ArrivalClaimCandidate, ArrivalClaimOutcome, ArrivalClaimRecord, ArrivalCreditCandidate,
  ArrivalCreditOutcome, ArrivalCreditRecord, ArrivalExpectation, StellarCall,
} from "@sync-stellar/plugin-cctp";
import type { ArrivalIntent, ArrivalReceiverConfig, GroupReceiverFacts, VerifiedDestination } from "./model.ts";

export interface ArrivalReceiverInfo {
  readonly exists: boolean;
  readonly codeHash: string | null;
  readonly config: ArrivalReceiverConfig | null;
  readonly finalized: boolean | null;
  /** Set for a deposit receiver of the pinned code. */
  readonly group?: GroupReceiverFacts;
}

export interface ArrivalAction extends StellarCall {
  readonly actionKey: string;
  readonly kind: "CCTP_MINT" | "RECEIVER_FINALIZE" | "RECEIVER_RECOVER";
  readonly groupId?: string | null;
}

export interface ArrivalChainPort {
  now(): number;
  latestLedger(): Promise<number>;
  receiverInfo(address: string): Promise<ArrivalReceiverInfo>;
  /** Ledgers the receivers' shared code entry still has to live; 0 when it is archived or not there. */
  receiverCodeLedgersLeft(): Promise<number>;
  /** Binding and trustline check: G/M account (external wallet or receiver payee) or passkey account binding. */
  verifyAccount(address: string, role: "ACCOUNT" | "RECEIVER_PAYEE"): Promise<void>;
  isNonceUsed(nonce: string): Promise<boolean>;
  confirmedTx(actionKey: string): Promise<string | null>;
  execute(action: ArrivalAction): Promise<{ state: string; txHash: string | null }>;
  /** Confirmed events of these contracts; with `fromLedger`, none older need be read. */
  events(contracts: readonly string[], fromLedger?: number): Promise<readonly ChainEvent[]>;
  balance(token: string, holder: string): Promise<bigint>;
}

export interface ArrivalClaimStatus {
  readonly claimable: boolean;
  readonly reason?: string;
  readonly expiresAt?: number;
}

/** Database behind this port (migration 0025): unique (source_domain, nonce), message_hash and claim_id credit. */
export interface ArrivalStore {
  createIntent(intent: ArrivalIntent): Promise<{ created: boolean; existing: ArrivalIntent }>;
  getIntent(id: string): Promise<ArrivalIntent | null>;
  markBurnIssued(id: string, at: number): Promise<boolean>;
  recordSourceTx(id: string, txHash: string): Promise<"RECORDED" | "EXISTS" | "CONFLICT">;
  claimStatus(intent: ArrivalIntent, now: number): Promise<ArrivalClaimStatus>;
  saveClaim(candidate: ArrivalClaimCandidate): Promise<ArrivalClaimOutcome>;
  saveCredit(candidate: ArrivalCreditCandidate): Promise<ArrivalCreditOutcome>;
  getClaim(sourceDomain: number, nonce: string): Promise<ArrivalClaimRecord | null>;
  getCredit(claimId: string): Promise<ArrivalCreditRecord | null>;
  getDestinationTx(sourceDomain: number, nonce: string): Promise<string | null>;
  recordDestination(sourceDomain: number, nonce: string, txHash: string): Promise<void>;
  recordRecovery(sourceDomain: number, nonce: string, txHash: string, atoms: bigint): Promise<void>;
  /** How many recoveries of this arrival are on record: each further one needs an action key of its own. */
  recoveryCount(arrivalId: string): Promise<number>;
  quarantine(networkRef: string, reason: string, trace: Record<string, unknown>): Promise<void>;
}

export interface ArrivalRouteGate {
  assert(sourceDomain: number, destinationDomain?: number): void;
}

export interface ArrivalVerificationPorts {
  readonly chain: ArrivalChainPort;
  readonly store: ArrivalStore;
  /** Defaults to plugins/cctp assertArrivalRouteEnabled (every flag off). */
  readonly gate?: ArrivalRouteGate;
  readonly now?: () => number;
}

export interface ArrivalResolution {
  readonly intent: ArrivalIntent;
  readonly viewed: VerifiedDestination;
  readonly expectation: ArrivalExpectation;
}

export type { ArrivalRecipient };
