/**
 * A payment is shown as paid only with a receipt that matches what was signed. The server's "confirmed" alone is not
 * enough: the receipt must be this payment's (its reference), leave the same address, reach the same payee, and carry
 * the same asset, amount and fee. What this tab signed is preferred over what the server says about the payment now.
 */
import type { PaymentDto, TransferReceiptDto } from "@sync-stellar/schemas";
import { api } from "./api.ts";
import type { Asked } from "./asked.ts";
import { ASSET_IDS } from "./requests.ts";

/** `missing`: no receipt of this payment has arrived. `differs`: one has, and it is not what was approved. */
export type Unproven = "missing" | "differs" | null;

export function receiptProblem(payment: PaymentDto, asked: Asked | null, receipts: readonly TransferReceiptDto[]): Unproven {
  // A group deposit leaves no transfer receipt; the group's own history is its record.
  if (payment.kind !== "PAYMENT" || payment.state !== "CONFIRMED") return null;
  const found = receipts.filter((r) => r.intentId === payment.id && r.direction === "SENT");
  if (found.length === 0) return "missing";
  const feeAsset = asked?.feeMode ?? payment.fee?.asset;
  const feeAtoms = asked?.signed?.feeAtoms ?? payment.fee?.atoms;
  const matches = found.every((r) =>
    r.ownAddress === payment.source.address
    && r.toAddress === (asked?.signed?.to ?? asked?.address ?? payment.payee.address)
    && r.assetId === ASSET_IDS[asked?.asset ?? payment.asset]
    && r.amountAtoms === (asked?.atoms ?? payment.amountAtoms)
    && !!r.fee && !!feeAsset && r.fee.assetId === ASSET_IDS[feeAsset] && r.fee.atoms === feeAtoms
    && (payment.txHash === null || r.txHash === payment.txHash));
  return matches ? null : "differs";
}

/** The newest receipts, and older pages only while the wanted one is not among them. */
export async function receiptsOf(intentId: string, signal: AbortSignal): Promise<TransferReceiptDto[]> {
  let before: string | undefined;
  for (let page = 0; page < 5; page++) {
    const { receipts } = await api("listReceipts", { query: { limit: "100", ...(before ? { before } : {}) }, signal });
    const found = receipts.filter((r) => r.intentId === intentId);
    if (found.length || receipts.length < 100) return found;
    before = receipts.at(-1)!.id;
  }
  return [];
}
