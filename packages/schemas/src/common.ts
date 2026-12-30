/** Browser-safe: this package is shared with the web client, so it imports only zod and types. */
import { z } from "zod";
import type { EventKind, EvidenceLevel, Quality } from "@sync-stellar/plugin-sdk";

export const uuidSchema = z.uuid();
export const hex32Schema = z.string().regex(/^[0-9a-f]{64}$/);
export const timestampSchema = z.iso.datetime();
export const ledgerSchema = z.number().int().positive();
export const addressSchema = z.string().regex(/^[GC][A-Z2-7]{55}$/);
export const base64UrlSchema = z.string().min(1).max(8192).regex(/^[A-Za-z0-9_-]+$/);
/**
 * What typed text may not hold: control characters, lone surrogates and the marks that override the direction of
 * text. Joiners (U+200C, U+200D) and direction marks stay, which emoji and several scripts need.
 */
const UNSAFE = /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u;
export const isPlainLine = (text: string): boolean => !UNSAFE.test(text);
/** Line breaks and tabs are part of a message. */
export const isPlainText = (text: string): boolean => !UNSAFE.test(text.replace(/[\n\r\t]/g, ""));

export const seqSchema = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);

const I128_MAX = (1n << 127n) - 1n;
/** Amounts are canonical decimal atom strings, never numbers. */
export const atomsSchema = z.string().regex(/^(0|[1-9][0-9]{0,38})$/).refine((s) => !/^[0-9]+$/.test(s) || BigInt(s) <= I128_MAX, "exceeds i128");

/** Mirrors the `executions.state` constraint and chain-stellar's ExecutionState. */
export const TRANSACTION_STATES = [
  "PROPOSED", "VALIDATED", "RESERVED", "SIMULATED", "SIGNED_PERSISTED", "SUBMITTED", "CONFIRMED", "RECONCILED", "REJECTED", "FAILED", "UNKNOWN",
] as const;
export type TransactionState = (typeof TRANSACTION_STATES)[number];
export const transactionStateSchema = z.enum(TRANSACTION_STATES);

/**
 * `finality` is the discriminator a client branches on. Only the CONFIRMED branch may be shown as done.
 * UNKNOWN means the outcome is being resolved by hash: it is neither a failure nor a success.
 */
export const transactionSchema = z.discriminatedUnion("finality", [
  z.object({ finality: z.literal("PENDING"), state: z.enum(["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED", "SIGNED_PERSISTED", "SUBMITTED"]), txHash: hex32Schema.nullable() }),
  z.object({ finality: z.literal("CONFIRMED"), state: z.enum(["CONFIRMED", "RECONCILED"]), txHash: hex32Schema, ledger: ledgerSchema.nullable() }),
  z.object({ finality: z.literal("FAILED"), state: z.enum(["REJECTED", "FAILED"]), txHash: hex32Schema.nullable() }),
  z.object({ finality: z.literal("UNKNOWN"), state: z.literal("UNKNOWN"), txHash: hex32Schema.nullable() }),
]);
export type Transaction = z.infer<typeof transactionSchema>;

export const QUALITIES = ["OK", "MISSING", "STALE", "INVALID", "DIVERGENT"] as const satisfies readonly Quality[];
export const qualitySchema = z.enum(QUALITIES);
export const EVIDENCE_LEVELS = ["LOCAL_UNIT", "LOCAL_UPSTREAM", "TESTNET_READ", "TESTNET_LIVE"] as const satisfies readonly EvidenceLevel[];
export const evidenceLevelSchema = z.enum(EVIDENCE_LEVELS);

export const EVENT_KINDS = [
  "MESSAGE", "MEMBER_JOINED", "PREFERENCES_EXTRACTED", "PREFERENCES_CONFIRMED", "CONFLICT_DETECTED", "MANDATE_PROPOSED",
  "MANDATE_APPROVED", "MANDATE_ACTIVE", "MANDATE_PAUSED", "AGENT_REVOKED", "FUNDING_STATE", "SHARES_CREDITED",
  "OBSERVATION_REFRESHED", "PLAN_PROPOSED", "PLAN_DENIED", "TX_STATE", "REDEEM_STATE", "RISK_ALERT", "WATCH_ALERT",
] as const satisfies readonly EventKind[];

export const eventSchema = z.object({
  schemaVersion: z.literal(1),
  id: uuidSchema,
  groupId: uuidSchema,
  seq: seqSchema,
  actor: z.string(),
  kind: z.enum(EVENT_KINDS),
  occurredAt: timestampSchema,
  correlationId: z.string().nullable(),
  visibility: z.literal("GROUP"),
  payload: z.unknown(),
});
export type ChatEvent = z.infer<typeof eventSchema>;
export const eventPageSchema = z.object({ events: z.array(eventSchema), cursor: seqSchema });
const ofLaterKind = (event: unknown): boolean => {
  const kind = (event as { kind?: unknown } | null)?.kind;
  return typeof kind === "string" && !(EVENT_KINDS as readonly string[]).includes(kind);
};
/**
 * For a page's reading only; the server stays with the strict one. An event of a kind this version does not know is left
 * out, and the cursor, which is the server's, still passes it. Anything else that is wrong still fails the whole page.
 */
export const readableEventPageSchema = z.preprocess((page) => {
  const events = (page as { events?: unknown } | null)?.events;
  return Array.isArray(events) ? { ...(page as object), events: events.filter((e) => !ofLaterKind(e)) } : page;
}, eventPageSchema);
export type EventPageDto = z.infer<typeof eventPageSchema>;

export const ERROR_CODES = [
  "REQUEST_INVALID", "BODY_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE", "ROUTE_NOT_FOUND", "UNAUTHENTICATED", "SESSION_EXPIRED", "AUTH_FAILED",
  "ORIGIN_REFUSED", "RATE_LIMITED", "IDEMPOTENCY_KEY_REQUIRED", "IDEMPOTENCY_CONFLICT", "IDEMPOTENCY_IN_PROGRESS",
  "IDEMPOTENCY_OUTCOME_UNKNOWN", "IDEMPOTENCY_REPLAY_UNAVAILABLE", "GROUP_NOT_FOUND", "RESOURCE_NOT_FOUND", "INVITE_INVALID",
  "INVITE_TTL_INVALID", "RESTORE_NEEDED", "NOTHING_TO_WAKE", "WAKE_PENDING", "ALREADY_MEMBER", "GROUP_FULL", "GROUP_NAME_INVALID", "GROUP_NAME_RESERVED", "MESSAGE_INVALID", "CURSOR_INVALID", "CURSOR_EXPIRED", "LIMIT_INVALID",
  "PREFERENCES_INVALID", "PREFERENCES_MISSING", "STALE_REVISION", "SOURCE_MESSAGE_UNKNOWN", "SOURCE_MESSAGE_MISSING",
  "MEMBER_ACCOUNT_MISSING", "ACCOUNT_NOT_VERIFIED", "MEMBER_COUNT_INVALID", "MEMBER_ADDRESS_INVALID", "MEMBER_DUPLICATE", "AGENT_IS_MEMBER",
  "DEADLINE_NOT_IN_FUTURE", "MANDATE_NOT_OPEN", "GROUP_OPENED", "PROPOSAL_GONE", "APPROVAL_EXPIRED", "NOT_A_VOTER", "NOT_DEPLOYED", "OPERATION_EXPIRED",
  "SIGNATURE_INVALID", "WALLET_PROOF_REFUSED", "WALLET_UNSUPPORTED", "QUOTA_EXCEEDED", "FEE_CEILING_EXCEEDED", "SPONSOR_LOW", "AMOUNT_NOT_CANONICAL", "AMOUNT_OUT_OF_RANGE", "AMOUNT_PRECISION_UNSUPPORTED", "ASSET_UNKNOWN", "ASSET_MISMATCH", "INSUFFICIENT_SHARES", "ZERO_AMOUNT",
  "BURN_ALREADY_ISSUED", "SCHEDULE_REFUSED", "TERMS_MISMATCH", "SCHEDULE_CLOSED",
  "USERNAME_INVALID", "USERNAME_TAKEN", "USERNAME_WAIT", "USERNAME_RESERVED", "USERNAME_ALREADY_SET", "DISPLAY_NAME_RESERVED", "PHOTO_INVALID", "REQUEST_LIMIT",
  "BLOCKED_BY_YOU", "CANNOT_MESSAGE",
  "CODE_INVALID", "EMAIL_UNSUPPORTED", "CONFIRMATION_REQUIRED", "LOGIN_METHOD_TAKEN", "LOGIN_METHOD_STATE", "LAST_LOGIN_METHOD",
  "REQUESTS_DISABLED", "CANNOT_REQUEST", "REQUEST_PAYING", "REQUEST_NOT_OPEN", "REQUEST_NOT_PAYABLE", "RECIPIENT_NOT_ACTIVATED",
  "IDEMPOTENCY_KEY_INVALID", "RECEIPT_INVALID", "RECEIPT_CONFLICT", "EXPORT_TOO_LARGE",
  "PAYMENT_NOT_POSSIBLE", "PAYMENT_STATE", "PAYMENT_EXPIRED", "PAYMENT_CHANGED", "PAYMENT_PENDING", "PAYMENT_ALREADY_MADE",
  "RECIPIENT_CANNOT_RECEIVE", "DESTINATION_MISSING", "MEMO_REQUIRED",
  "PAYMENT_REFUSED", "FEE_UNAVAILABLE", "FEE_ABOVE_MAXIMUM", "NOT_ENOUGH_FUNDS", "ACTIVATION_NOT_GRANTED",
  "INVOICES_DISABLED", "CHECKOUT_DISABLED", "ROLE_REQUIRED", "CANNOT_GRANT", "LAST_OWNER", "BUSINESS_LIMIT", "INVOICE_LIMIT", "LINK_LIMIT", "INVOICE_STATE", "INVOICE_CHANGED", "ISSUE_PROOF_REFUSED",
  "INVOICE_TAMPERED", "INVOICE_NOT_PAYABLE", "INVOICE_PAYING", "HOLD_LIMIT", "INVOICE_ADDRESS_CHANGED", "PAYMENT_NOT_FOUND", "PAYMENT_NOT_FOR_INVOICE", "PAYMENT_CONFLICT", "RESOLUTION_REFUSED", "REFUND_NOT_PROVEN", "GUEST_TRANSACTION_CHANGED",
  "CAPABILITY_UNAVAILABLE", "READ_UNAVAILABLE", "EARLIER_APPROVAL_LIVE", "EARLIER_APPROVAL_APPLIED", "EARLIER_APPROVAL_UNCHECKED", "EARLIER_APPROVAL_UNREADABLE", "AGENT_BUSY", "INTERNAL",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
export const errorSchema = z.object({
  error: z.object({ code: z.enum(ERROR_CODES), requestId: z.string(), field: z.string().optional() }),
});
export type ApiError = z.infer<typeof errorSchema>;

/** The newest message of a chat, for a list: one line of plain text of at most 120 characters (code points). */
export const lastMessageSchema = z.object({ text: z.string(), senderName: z.string(), at: timestampSchema });
export type LastMessage = z.infer<typeof lastMessageSchema>;
