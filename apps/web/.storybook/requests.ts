/** Made-up requests for money and receipts, in the server's own shapes. */
import type { PaymentRequestDto, TransferReceiptDto } from "@sync-stellar/schemas";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { ago, ahead, contract, RAVI, TX, uuid } from "./example.ts";

export const request = (over: Partial<PaymentRequestDto> = {}): PaymentRequestDto => ({
  id: uuid("b"), direction: "INCOMING", personId: RAVI, assetId: ASSET_IDS.USDC, amountAtoms: "425000000", note: "Half of the flat",
  createdAt: ago(90), expiresAt: ahead(6 * 1440), state: "open", ending: null, attention: null, intentId: null, payments: [], ...over,
});
export const paidBy = (over: Partial<PaymentRequestDto["payments"][number]> = {}): PaymentRequestDto["payments"][number] =>
  ({ receiptId: uuid("c"), assetId: ASSET_IDS.USDC, amountAtoms: "425000000", txHash: TX, toRequester: true, ...over });
export const receipt = (over: Partial<TransferReceiptDto> = {}): TransferReceiptDto => ({
  id: uuid("c"), direction: "SENT", personId: RAVI, assetId: ASSET_IDS.USDC, amountAtoms: "425000000", ownAddress: contract("A"),
  toAddress: contract("B"), fee: { assetId: ASSET_IDS.USDC, atoms: "25000" }, txHash: TX, ledger: 1000, confirmedAt: ago(20), requestId: uuid("b"), intentId: null, ...over,
});
/** The most digits an amount can have. */
export const HUGE = "170141183460469231731687303715884105727";
