/**
 * What the invoice service is told from outside. Implemented by the API. The payment engine and receiving address ports
 * are the ones payment requests use; a business's receiving address is its wallet controller's verified one.
 */
import type { FixedTerms, PaymentPort as RequestsPaymentPort } from "@sync-stellar/requests";
import type { IssueAssertion, IssueProof } from "./wire.ts";

export type { ConfirmedEffect, FixedTerms, IntentStatus, Receiving, ReceivingPort } from "@sync-stellar/requests";

/** The engine as requests know it, except that an invoice says which ID the intent is to have (`paymentIdText`). */
export interface PaymentPort extends Omit<RequestsPaymentPort, "create"> {
  create(payerId: string, key: string, fixed: FixedTerms, choices: Readonly<Record<string, unknown>>, intentId: string): Promise<string>;
}

/** The issuer's passkey approval of a descriptor. */
export interface IssuerPort {
  /**
   * Verifies an assertion by one of this user's active passkeys whose challenge is the 32 bytes of `digest` (hex), for
   * this site, with user verification. Returns what `check` needs, as JSON. Throws when it does not verify.
   */
  verify(userId: string, digest: string, assertion: IssueAssertion): Promise<Record<string, string>>;
  /** Verifies the stored signature again. False when it does not hold for this user and digest. */
  check(userId: string, digest: string, proof: Record<string, string>): Promise<boolean>;
  /** What a payer is given of a stored proof, to check it themselves. */
  publish(proof: Record<string, string>): IssueProof;
}

/** One transfer of a successful transaction, as the ledger shows it. */
export interface VerifiedTransfer {
  readonly networkId: string;
  readonly txHash: string;
  /** The operation's place in the transaction. */
  readonly opIndex: number;
  readonly ledger: number;
  /** The ledger's close time. */
  readonly closedAt: string;
  readonly from: string;
  readonly to: string;
  /** The registry's ID, or `other:<contract or code:issuer>` for an asset it does not list. */
  readonly assetId: string;
  readonly atoms: string;
  /** The transaction's memo hash, hex, or null. */
  readonly memoHash: string | null;
}
export type LedgerTransaction =
  | { readonly state: "CONFIRMED"; readonly transfers: readonly VerifiedTransfer[] }
  /** It is on the ledger and failed: it moved nothing and never will. */
  | { readonly state: "FAILED" }
  /**
   * `closed`: the node's complete history passes `validUntil` without it, so it can never land. False whenever that
   * cannot be shown, including when no `validUntil` was given.
   */
  | { readonly state: "NOT_FOUND"; readonly closed: boolean };
export interface LedgerPort {
  /** By hash. Throws when it cannot read; never answers from a client's or a submission's word. */
  lookup(txHash: string, validUntil: string | null): Promise<LedgerTransaction>;
}
export interface GuestPort {
  /**
   * One unsigned transaction moving exactly `atoms` of `assetId` from `from` to `to`, with `reference` as its memo hash
   * where the transaction can carry one, and `validUntil` as its upper time bound. Sends nothing, signs nothing.
   */
  build(terms: {
    networkId: string; from: string; to: string; assetId: string; atoms: string; reference: string; validUntil: string;
  }): Promise<{ xdr: string; txHash: string }>;
  /** True only if `signedXdr` is, on `networkId`, exactly the transaction whose hash is `txHash`, with a signature. */
  isPrepared(networkId: string, signedXdr: string, txHash: string): boolean;
  /** Submits it. May throw, which says nothing about whether it will land: only the ledger does. */
  send(signedXdr: string): Promise<void>;
}
