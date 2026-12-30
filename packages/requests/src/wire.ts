/** The HTTP shapes of requests, receipts and chat cards. Their one definition is in `@sync-stellar/schemas`, which the browser reads too. */
export {
  chatCardPageSchema, exportQuery, newPaymentRequestBodySchema, pageQuery, paymentRequestListSchema, paymentRequestSchema,
  payPaymentRequestBodySchema, payPaymentRequestResponseSchema, transferReceiptListSchema, transferReceiptSchema,
  type ChatCardPage, type NewPaymentRequestBody, type PaymentRequestDto, type PayPaymentRequestBody, type TransferReceiptDto,
} from "@sync-stellar/schemas";
