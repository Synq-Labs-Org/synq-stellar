/** What the payment engine and the account directory must provide. Implemented outside this package. */

/** What a request fixes about the payment. The engine's PAYMENT (or CREATE_AND_PAY) terms must use exactly these. */
export interface FixedTerms {
  readonly networkId: string;
  readonly recipient: Receiving;
  readonly assetId: string;
  readonly amountAtoms: string;
  readonly reference: string;
}
/** The requester's verified receiving address and its version, read by the server. */
export interface Receiving {
  readonly kind: "CLASSIC_G" | "CONTRACT_C";
  readonly address: string;
  readonly bindingVersion: number;
}
export interface IntentStatus {
  readonly state: "DRAFT" | "QUOTED" | "AWAITING_SIGNATURE" | "SIGNED" | "SUBMITTED" | "CONFIRMED" | "FAILED" | "EXPIRED" | "CANCELLED" | "UNKNOWN";
  readonly reason: string | null;
  /** True only on proof from the ledger, or when nothing was ever handed out to sign: it can no longer come to have happened. */
  readonly closed: boolean;
}
/** A confirmed payment, from the ledger proof the engine holds and never from a client or a submission. */
export interface ConfirmedEffect {
  readonly networkId: string;
  readonly intentId: string;
  readonly txHash: string | null;
  readonly ledger: number;
  /** The ledger's close time, or failing that the intent's expiry: it did not happen later than this. */
  readonly landedBy: string;
  /** The owner of the intent. Never worked out from the sending address. */
  readonly payerId: string;
  /** The member the receiving address is verified to belong to, or null. */
  readonly recipientId: string | null;
  readonly payerAddress: string;
  readonly recipientAddress: string;
  readonly assetId: string;
  readonly atoms: string;
  readonly fee: { readonly assetId: string; readonly atoms: string } | null;
  readonly reference: string | null;
}
export interface PaymentPort {
  /** Creates the intent, or returns the one already made under this key. Returns its ID. A Refusal means none was made. */
  create(payerId: string, idempotencyKey: string, terms: FixedTerms, choices: Readonly<Record<string, unknown>>): Promise<string>;
  status(payerId: string, intentId: string): Promise<IntentStatus>;
  /** The engine's cancel: it may refuse, and a cancelled intent is not necessarily closed. */
  cancel(payerId: string, intentId: string): Promise<void>;
  confirmed(payerId: string, intentId: string): Promise<ConfirmedEffect | null>;
}
export interface ReceivingPort {
  /** Null while the member has no verified address that can receive. */
  receiving(userId: string): Promise<Receiving | null>;
}

/** One transfer of a successful transaction, as the ledger shows it. */
export interface SeenTransfer {
  readonly networkId: string;
  readonly txHash: string;
  readonly opIndex: number;
  readonly ledger: number;
  readonly closedAt: string;
  readonly from: string;
  readonly to: string;
  readonly assetId: string;
  readonly atoms: string;
}
/** The same reading of the ledger and the same guest transaction that invoice checkout uses, implemented outside. */
export interface PayLinkChain {
  /** By hash. Throws when it cannot read. `closed`: it can never land. */
  lookup(txHash: string, validUntil: string): Promise<
    { readonly state: "CONFIRMED"; readonly transfers: readonly SeenTransfer[] } | { readonly state: "FAILED" }
    | { readonly state: "NOT_FOUND"; readonly closed: boolean }>;
  /** One unsigned transaction moving exactly this, which cannot land after `validUntil`. Sends and signs nothing. */
  build(terms: { networkId: string; from: string; to: string; assetId: string; atoms: string; reference: string; validUntil: string }):
    Promise<{ xdr: string; txHash: string }>;
  /** True only if `signedXdr` is exactly the transaction whose hash is `txHash`, with a signature. */
  isPrepared(networkId: string, signedXdr: string, txHash: string): boolean;
  send(signedXdr: string): Promise<void>;
}
