/**
 * The HTTP shapes. All routes need a session; the actor is never taken from the request. `:id` of a request, receipt or
 * chat that is not the actor's answers RESOURCE_NOT_FOUND.
 *
 * POST /v1/people/contacts/:userId/payment-requests  newPaymentRequestBodySchema, Idempotency-Key is the client key  -> paymentRequestSchema
 * GET  /v1/payment-requests          pageQuery                  -> { requests: paymentRequestSchema[] }
 * GET  /v1/payment-requests/:id                                 -> paymentRequestSchema (calls `refresh`)
 * POST /v1/payment-requests/:id/pay       payPaymentRequestBodySchema -> payPaymentRequestResponseSchema
 * POST /v1/payment-requests/:id/abandon   {}                    -> paymentRequestSchema
 * POST /v1/payment-requests/:id/decline   {}                    -> paymentRequestSchema
 * POST /v1/payment-requests/:id/cancel    {}                    -> paymentRequestSchema
 * GET  /v1/receipts                  pageQuery                  -> { receipts: transferReceiptSchema[] }
 * GET  /v1/receipts/export           exportQuery                -> text/csv, attachment
 * GET  /v1/receipts/:id                                         -> transferReceiptSchema
 * GET  /v1/payment-notices                                      -> paymentNoticeListSchema
 * POST /v1/payment-notices/:id/read        {}                    -> ok
 * GET  /v1/chats/:id/cards           { after?, limit? } as messages -> chatCardPageSchema
 *
 * `:id/pay` returns the payment's ID: the client goes on with the payment API's signing payload, authorise and submit.
 *
 * Error codes: REQUESTS_DISABLED, CANNOT_REQUEST, REQUEST_LIMIT, REQUEST_INVALID, REQUEST_PAYING, REQUEST_NOT_OPEN,
 * REQUEST_NOT_PAYABLE, RECIPIENT_NOT_ACTIVATED, ASSET_UNKNOWN, ZERO_AMOUNT, AMOUNT_NOT_CANONICAL, IDEMPOTENCY_CONFLICT,
 * IDEMPOTENCY_KEY_INVALID, RECEIPT_INVALID, RECEIPT_CONFLICT, EXPORT_TOO_LARGE.
 */
import { z } from "zod";

const id = z.uuid();
const time = z.iso.datetime();
const atoms = z.string().regex(/^(0|[1-9][0-9]{0,38})$/);
const assetId = z.string().min(1).max(300);
const seq = z.string().regex(/^[0-9]{1,19}$/);
const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

export const newPaymentRequestBodySchema = z.strictObject({
  assetId, amountAtoms: atoms, note: z.string().max(280).nullable().optional(), expiresInSeconds: z.number().int().min(3600).max(2_592_000).optional(),
});
/** What only the payer chooses, as in `createPaymentRequestSchema` of the payment API. The request fixes the rest. */
export const payPaymentRequestBodySchema = z.strictObject({
  source: z.discriminatedUnion("type", [z.strictObject({ type: z.literal("ACCOUNT") }), z.strictObject({ type: z.literal("WALLET"), walletId: id })]),
  feeMode: z.enum(["XLM", "USDC"]),
  maxFeeAtoms: atoms,
});
export const pageQuery = z.strictObject({ before: id.optional(), limit: z.coerce.number().int().min(1).max(100).optional() });
export const exportQuery = z.strictObject({ from: time.optional(), to: time.optional() });

export const paymentRequestSchema = z.object({
  id, direction: z.enum(["INCOMING", "OUTGOING"]), personId: id, assetId, amountAtoms: atoms, note: z.string().nullable(),
  createdAt: time, expiresAt: time, state: z.enum(["open", "paying", "paid", "declined", "cancelled", "expired", "attention"]),
  ending: z.enum(["CONTACT_ENDED", "REQUESTER_CANCELLED", "PAYER_DECLINED"]).nullable(), attention: z.string().nullable(), intentId: hex32.nullable(),
  payments: z.array(z.object({ receiptId: id, assetId, amountAtoms: atoms, txHash: hex32.nullable(), toRequester: z.boolean() })),
});
export const payPaymentRequestResponseSchema = z.object({ intentId: hex32, request: paymentRequestSchema });
export const paymentRequestListSchema = z.object({ requests: z.array(paymentRequestSchema) });
export const transferReceiptSchema = z.object({
  id, direction: z.enum(["SENT", "RECEIVED"]), personId: id.nullable(), assetId, amountAtoms: atoms, ownAddress: z.string(),
  toAddress: z.string().nullable(), fee: z.object({ assetId, atoms }).nullable(), txHash: hex32.nullable(), ledger: z.number().int(),
  confirmedAt: time, requestId: id.nullable(), intentId: hex32.nullable(),
});
export const transferReceiptListSchema = z.object({ receipts: z.array(transferReceiptSchema) });
export const chatCardPageSchema = z.object({
  cards: z.array(z.object({
    id, seq, afterSeq: seq, kind: z.enum(["REQUEST", "PAYMENT_SENT", "PAYMENT_RECEIVED", "PAYMENT_FAILED"]), createdAt: time,
    request: paymentRequestSchema.nullable(), receipt: transferReceiptSchema.nullable(), intentId: hex32.nullable(),
  })),
  cursor: seq,
});

export type NewPaymentRequestBody = z.infer<typeof newPaymentRequestBodySchema>;
export type PayPaymentRequestBody = z.infer<typeof payPaymentRequestBodySchema>;
export type PaymentRequestDto = z.infer<typeof paymentRequestSchema>;
export type TransferReceiptDto = z.infer<typeof transferReceiptSchema>;
export type ChatCardPage = z.infer<typeof chatCardPageSchema>;

export const paymentNoticeSchema = z.object({
  id, kind: z.enum(["RECEIVED", "DECLINED", "CANCELLED", "EXPIRED", "PAID", "ATTENTION"]), requestId: id, personId: id, createdAt: time, read: z.boolean(),
});
export const paymentNoticeListSchema = z.object({ notices: z.array(paymentNoticeSchema), unread: z.number().int().nonnegative() });
export type PaymentNoticeList = z.infer<typeof paymentNoticeListSchema>;
