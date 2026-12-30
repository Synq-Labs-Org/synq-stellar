/**
 * What the member typed or chose, kept for this tab so that what is signed is compared with it and not only with what
 * the server says. A payment this tab did not start is not signed here.
 */
import type { CreatePaymentRequest, PayPaymentRequestBody } from "@sync-stellar/schemas";

export interface Asked {
  kind: "PAYMENT" | "GROUP_DEPOSIT";
  asset: "XLM" | "USDC";
  atoms: string;
  feeMode: "XLM" | "USDC";
  maxFeeAtoms: string;
  /** The linked wallet chosen to pay, or null for the Sync account. */
  wallet: string | null;
  /** Exactly one of the three says who was chosen. */
  address?: string;
  personId?: string;
  groupId?: string;
  /** Set when an approval is given: what the signature covered. The receipt is held to it. */
  signed?: { to: string; feeAtoms: string };
  /** How this payment was made, so that the same one can be made again when its price no longer holds. */
  again?: { body: CreatePaymentRequest } | { requestId: string; body: PayPaymentRequestBody };
  /** Who or how much is as a card filled it from the person's own words: the review says so. */
  filled?: true;
  /** This pays an invoice: paying again starts from its checkout, never as an ordinary payment. */
  invoice?: true;
  /** The fee of the attempt this one replaces, to show beside the new one. */
  before?: { asset: "XLM" | "USDC"; atoms: string };
}

const KEY = "sync.asked";
const load = (): Record<string, Asked> => {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Record<string, Asked>; } catch { return {}; }
};
export const askedFor = (id: string): Asked | null => load()[id] ?? null;
export function remember(id: string, asked: Asked): void {
  try { sessionStorage.setItem(KEY, JSON.stringify({ ...load(), [id]: asked })); } catch { /* it will refuse to sign */ }
}
/** On sign out, and after a test. */
export function clearPaymentMemory(): void {
  sessionStorage.removeItem(KEY);
  sessionStorage.removeItem("sync.payments");
}
