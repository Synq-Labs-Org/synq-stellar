/** Made-up requests for money and receipts, in the server's own shapes. */
import type { BillDto, BillPartDto, BillsCan, PaymentRequestDto, TransferReceiptDto } from "@sync-stellar/schemas";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { ADA, ago, ahead, contract, ok, RAVI, TX, uuid } from "./example.ts";
import type { Reply } from "./world.ts";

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
/** One part of a bill, still to be paid. */
export const billPart = (over: Partial<BillPartDto> = {}): BillPartDto => ({
  id: uuid("e"), personId: RAVI, label: null, amountAtoms: "200000000", state: "waiting", requestId: uuid("f"), sealed: null, expiresAt: ahead(6 * 1440),
  remindedAt: null, mine: false, txHash: null, linkExpiresAt: null, paidAt: null, ...over,
});
/** A bill of a direct chat that Ada made, made after the second message. */
export const bill = (over: Partial<BillDto> = {}): BillDto => ({
  id: uuid("9"), creatorId: ADA, direction: "OWED_TO_ME", private: false, groupId: null, chatId: uuid("8"), afterSeq: "2", createdAt: ago(100),
  assetId: ASSET_IDS.XLM, totalAtoms: "400000000", ownAtoms: "200000000", title: "Dinner", parts: [billPart()], ...over,
});
/** The bill cards of any direct chat, as a server that starts everything answers. With none, the chat has no bills yet. */
export const chatBills = (bills: BillDto[] = [], can: BillsCan = { split: true, link: true, ask: true, pay: true }): Reply =>
  ok(/\/v1\/chats\/[^/]+\/bills$/, { bills, can });
/** The most digits an amount can have. */
export const HUGE = "170141183460469231731687303715884105727";
