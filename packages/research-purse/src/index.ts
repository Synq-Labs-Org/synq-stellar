/**
 * Research purse: an off-vault account with its own key that pays for data. It never holds member principal.
 * Amounts are asset atoms (testnet USDC has 7 decimals). Every refusal is a `Refusal` with a stable code.
 *
 * Life of one paid call, keyed by one `requestKey`:
 *   check(quote)            no write; refuse before any network call
 *   reserve(request)        holds the amount (RESERVED). Same key + same request returns the same reservation.
 *   begin(key, payment)     RESERVED -> PAYING, once. Persist what will be sent BEFORE sending it. A second call is refused.
 *   settle(key, proof)      -> SETTLED; records what was really paid, frees the rest, returns the receipt
 *   release(key, why)       -> RELEASED; from PAYING/UNCERTAIN only with proof that nothing was or can be paid
 *   uncertain(key, reason)  PAYING -> UNCERTAIN; stays held until reconciled by hash
 *
 * MPP session: reserve the whole channel deposit (amount = deposit) with its session terms, begin() with the open tx,
 * funded() once that tx is confirmed, settle() with what the close really paid; the unused part is freed by settle.
 * Until funded() the deposit is held against the balance, even if it has already left: available is never overstated.
 */
export const PURSE_NETWORK = "stellar:testnet";
/** Circle testnet USDC, Stellar Asset Contract. */
export const TESTNET_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

export type PaymentMode = "X402" | "MPP_CHARGE" | "MPP_SESSION";

/** One allowlisted service. `resource` is matched exactly, including path and query. */
export interface ServiceGrant {
  readonly id: string;
  readonly resource: string;
  readonly method: "GET" | "POST";
  readonly modes: readonly PaymentMode[];
  readonly network: typeof PURSE_NETWORK;
  readonly asset: string;
  readonly recipient: string;
  /** The most one call may cost. For a session this caps the unit price, not the deposit. */
  readonly maxPerCall: bigint;
  /** Required for MPP_SESSION. */
  readonly session?: {
    readonly unitPriceAtoms: bigint;
    readonly channelWasmHash: string;
    readonly minRefundWaitingLedgers: number;
    readonly maxDeposit: bigint;
  };
  readonly expiresAt: Date;
  /** True when we run the service ourselves. Copied into every receipt. */
  readonly developerRun: boolean;
}

export interface PurseLimits {
  readonly perCall: bigint;
  readonly perPeriod: bigint;
  readonly periodSeconds: number;
  /** Lifetime cap of this purse. */
  readonly total: bigint;
  /** The most one session deposit may be, apart from perCall. Without it no session is admitted. */
  readonly perSession?: bigint;
}

/** What a channel is agreed on besides the deposit and the recipient. */
export interface SessionTerms {
  readonly unitPriceAtoms: bigint;
  readonly channelWasmHash: string;
  readonly refundWaitingLedgers: number;
}

/** The terms being accepted, as read from the service challenge. */
export interface Quote {
  readonly resource: string;
  readonly method: "GET" | "POST";
  readonly network: string;
  readonly asset: string;
  readonly recipient: string;
  readonly amount: bigint;
  readonly expiresAt: Date;
  /** MPP_SESSION only, and required there. `amount` is then the deposit. */
  readonly session?: SessionTerms;
}

export interface ReserveRequest {
  /** One per paid call (or per session). 8..128 of [A-Za-z0-9._:-]. */
  readonly requestKey: string;
  readonly mode: PaymentMode;
  readonly quote: Quote;
}

export type ReservationState = "RESERVED" | "PAYING" | "UNCERTAIN" | "SETTLED" | "RELEASED";

export interface Reservation {
  readonly requestKey: string;
  readonly purseId: string;
  readonly serviceId: string;
  readonly mode: PaymentMode;
  readonly state: ReservationState;
  readonly quote: Quote;
  readonly quoteHash: string;
  /** Whatever begin() stored: signed auth entry, header, channel id. Never a secret key. */
  readonly payment: Readonly<Record<string, string>> | null;
  readonly txHash: string | null;
  readonly validUntilLedger: number | null;
  readonly paidAtoms: bigint | null;
  /** Ledger of the confirmed session deposit. */
  readonly fundedLedger: number | null;
  readonly createdAt: Date;
}

export interface PaymentAttempt {
  readonly payment: Readonly<Record<string, string>>;
  /** Known only if we build the transaction ourselves. */
  readonly txHash?: string;
  /** Ledger after which the signed payment can no longer execute. */
  readonly validUntilLedger?: number;
}

export interface SettlementProof {
  /** What left the purse, 0..quote.amount. */
  readonly paidAtoms: bigint;
  /** A hash settles exactly one request key. */
  readonly txHash: string;
  readonly ledger: number;
  /** sha256 of the delivered content, when there is one. */
  readonly contentHash?: string;
}

export type ReleaseProof =
  /** Only from RESERVED: nothing was signed or sent. */
  | { readonly kind: "NOT_SENT" }
  /** The signed payment's ledger bound passed and no transfer of it is on chain. */
  | { readonly kind: "EXPIRED_UNUSED"; readonly observedLedger: number }
  | { readonly kind: "FAILED_ON_CHAIN"; readonly txHash: string };

export interface Receipt {
  readonly requestKey: string;
  readonly purseId: string;
  readonly purseAccount: string;
  readonly serviceId: string;
  readonly developerRun: boolean;
  readonly mode: PaymentMode;
  readonly resource: string;
  readonly network: string;
  readonly asset: string;
  readonly recipient: string;
  readonly reservedAtoms: bigint;
  readonly paidAtoms: bigint;
  readonly quoteHash: string;
  readonly txHash: string;
  readonly ledger: number;
  readonly contentHash: string | null;
  readonly settledAt: Date;
  /** null for one-call payments and for sessions recorded before these terms were stored. */
  readonly session: SessionTerms | null;
}

export interface PurseBalance {
  readonly onChain: bigint;
  /** Open reservations whose money is, as far as is proven, still on the account. */
  readonly held: bigint;
  /** Confirmed session deposits not yet settled: already gone from onChain, still counted against the caps. */
  readonly inChannels: bigint;
  readonly available: bigint;
  readonly periodUsed: bigint;
  readonly periodRemaining: bigint;
  readonly totalUsed: bigint;
}

export interface ResearchPurse {
  readonly id: string;
  /** G address that pays. */
  readonly account: string;
  /** The grant that admits this quote, or a Refusal. Reads nothing and writes nothing. */
  check(mode: PaymentMode, quote: Quote): ServiceGrant;
  /** Refuses (and writes nothing) if not allowlisted, over a cap, or above what the purse holds. */
  reserve(request: ReserveRequest): Promise<Reservation>;
  begin(requestKey: string, attempt: PaymentAttempt): Promise<Reservation>;
  /** The session's open transaction (the hash given to begin) is confirmed. Repeating it changes nothing. */
  funded(requestKey: string, proof: { readonly txHash: string; readonly ledger: number }): Promise<Reservation>;
  settle(requestKey: string, proof: SettlementProof): Promise<Receipt>;
  release(requestKey: string, proof: ReleaseProof): Promise<Reservation>;
  uncertain(requestKey: string, reason: string): Promise<Reservation>;
  get(requestKey: string): Promise<Reservation | null>;
  receipt(requestKey: string): Promise<Receipt | null>;
  balance(): Promise<PurseBalance>;
}

export { createResearchPurse, quoteHash, type PurseOptions } from "./purse.ts";
export { loadPurseKeypair } from "./key.ts";
export { contentHash, inspectContent, OBSERVATIONS_SCHEMA, type ContentExpectation, type Delivery } from "./content.ts";
