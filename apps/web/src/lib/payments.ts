/** What a payment may be said to be, and what is still unsettled. */
import type { PaymentDto, PaymentState } from "@sync-stellar/schemas";
import { grouped } from "./amount.ts";
import type { Status } from "./status.ts";

export type AssetCode = PaymentDto["asset"];
export const ASSET_CODES: readonly AssetCode[] = ["XLM", "USDC"];
/** What a balance or a wallet's own send can be in: the payment assets, and EURC, which payments do not move. */
export type HeldAsset = AssetCode | "EURC";
export interface Amount { asset: HeldAsset; atoms: string }

export const money = (amount: Amount): string => `${grouped(amount.atoms)} ${amount.asset}`;
export const paid = (payment: PaymentDto): Amount => ({ asset: payment.asset, atoms: payment.amountAtoms });

/** What leaves the payer: one line per token. Two tokens are never added up. */
export function leaving(amount: Amount, fee: Amount): Amount[] {
  return amount.asset === fee.asset ? [{ asset: amount.asset, atoms: String(BigInt(amount.atoms) + BigInt(fee.atoms)) }] : [amount, fee];
}

export const shortAddress = (address: string): string => `${address.slice(0, 6)}…${address.slice(-6)}`;
export const payeeName = (payment: PaymentDto): string =>
  payment.payee.name ?? (payment.payee.type === "GROUP" ? "Your group deposit" : shortAddress(payment.payee.address));

/**
 * `open`: it may still go through. That is said of anything not confirmed that a signature already given could still
 * carry out, whatever the last attempt did.
 */
export type Outcome = "asking" | "pending" | "open" | "confirmed" | "failed";

export function outcomeOf(payment: Pick<PaymentDto, "state" | "closed">): Outcome {
  if (payment.state === "CONFIRMED") return "confirmed";
  if (payment.closed) return "failed";
  switch (payment.state) {
    case "DRAFT": case "QUOTED": case "AWAITING_SIGNATURE": return "asking";
    case "SIGNED": case "SUBMITTED": return "pending";
    case "UNKNOWN": case "FAILED": case "EXPIRED": case "CANCELLED": return "open";
  }
}

const ENDED: Partial<Record<PaymentState, string>> = { CANCELLED: "Cancelled", EXPIRED: "Expired", FAILED: "Failed" };

export function outcomeText(payment: Pick<PaymentDto, "state" | "closed">, unproven: "missing" | "differs" | null = null): { status: Status; label: string; detail: string } {
  if (unproven === "missing") return { status: "unknown", label: "Still checking", detail: "The server says this is confirmed, but its receipt has not arrived. It is not shown as paid until it does; do not pay this again." };
  if (unproven === "differs") return { status: "unknown", label: "Receipt does not match", detail: "The server says this is confirmed, but the receipt differs from what was approved. Do not pay again. Check the transaction on the public ledger." };
  switch (outcomeOf(payment)) {
    case "asking": return { status: "pending", label: "Not approved", detail: "Nothing has been sent. It needs your approval first." };
    case "pending": return {
      status: "submitted", label: "Pending",
      detail: payment.state === "SIGNED" ? "Approved, not sent to the network yet. It is not done until it reads Confirmed." : "Approved and on its way. It is not done until it reads Confirmed.",
    };
    case "open": return { status: "unknown", label: "May still go through", detail: "Still checking. It is not confirmed, and an approval that was asked for can still be used. This refreshes by itself; do not pay this again." };
    case "confirmed": return { status: "confirmed", label: "Confirmed", detail: "Read back from the ledger." };
    case "failed": return { status: "failed", label: ENDED[payment.state] ?? "Failed", detail: "It did not go through and no longer can. Nothing moved." };
  }
}

/** Confirmed, or ended so that nothing signed can still carry it out. Not yet approved, as the server reads it, is not over. */
export const over = (payment: Pick<PaymentDto, "state" | "closed">): boolean =>
  ["confirmed", "failed"].includes(outcomeOf(payment));

/** A signature of it may be in somebody's hands: a second approval now could pay twice. */
export const unsettled = (payment: PaymentDto): boolean =>
  ["pending", "open"].includes(outcomeOf(payment));

export function timeLeft(until: string | null, now: number): string | null {
  const ms = until === null ? NaN : Date.parse(until) - now;
  if (!(ms > 0)) return null;
  const seconds = Math.ceil(ms / 1000);
  return seconds < 120 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`;
}

/* Approvals sent from this tab whose end is not known, so that a lost answer does not invite a second payment. */
export interface Sent { id: string; to: string; liveUntil: string | null }
const KEY = "sync.payments";
export const sentPayments = (): Sent[] => {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as Sent[]; } catch { return []; }
};
const store = (list: Sent[]): void => {
  try { sessionStorage.setItem(KEY, JSON.stringify(list)); } catch { /* the server still refuses a second one */ }
};
export const rememberSent = (sent: Sent): void => store([sent, ...sentPayments().filter((s) => s.id !== sent.id)].slice(0, 20));
export const wasSent = (id: string): boolean => sentPayments().some((s) => s.id === id);
export const forgetSent = (id: string): void => store(sentPayments().filter((s) => s.id !== id));
