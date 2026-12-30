import { unanswered } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { ERROR_CODES, type ErrorCode } from "@sync-stellar/schemas";

/** Anything not listed is 400. Non-members get 403 with one code whether or not the group exists. */
const STATUS: Partial<Record<ErrorCode, number>> = {
  UNAUTHENTICATED: 401, SESSION_EXPIRED: 401, AUTH_FAILED: 401, ORIGIN_REFUSED: 403, GROUP_NOT_FOUND: 403, INVITE_INVALID: 403,
  NOT_A_VOTER: 403, RESOURCE_NOT_FOUND: 404, ROUTE_NOT_FOUND: 404, IDEMPOTENCY_CONFLICT: 409, IDEMPOTENCY_IN_PROGRESS: 409,
  IDEMPOTENCY_OUTCOME_UNKNOWN: 409, IDEMPOTENCY_REPLAY_UNAVAILABLE: 409, ALREADY_MEMBER: 409, GROUP_FULL: 409, STALE_REVISION: 409,
  MANDATE_NOT_OPEN: 409, GROUP_OPENED: 409, PROPOSAL_GONE: 409, SCHEDULE_REFUSED: 409, TERMS_MISMATCH: 409, SCHEDULE_CLOSED: 409, BURN_ALREADY_ISSUED: 409, NOT_DEPLOYED: 409,
  MEMBER_ACCOUNT_MISSING: 409, APPROVAL_EXPIRED: 410, OPERATION_EXPIRED: 410,
  BODY_TOO_LARGE: 413, UNSUPPORTED_MEDIA_TYPE: 415, RATE_LIMITED: 429, QUOTA_EXCEEDED: 429, SPONSOR_LOW: 503, CAPABILITY_UNAVAILABLE: 503, READ_UNAVAILABLE: 503,
  PAYMENT_STATE: 409, PAYMENT_EXPIRED: 410, PAYMENT_CHANGED: 409, PAYMENT_PENDING: 409, PAYMENT_ALREADY_MADE: 409,
  FEE_UNAVAILABLE: 503, ACTIVATION_NOT_GRANTED: 403, REQUESTS_DISABLED: 503, CANNOT_REQUEST: 403, REQUEST_PAYING: 409, REQUEST_NOT_OPEN: 409,
  REQUEST_NOT_PAYABLE: 409, RECIPIENT_NOT_ACTIVATED: 409, RECIPIENT_CANNOT_RECEIVE: 409, DESTINATION_MISSING: 409, MEMO_REQUIRED: 409, RECEIPT_CONFLICT: 409, EXPORT_TOO_LARGE: 413,
  INVOICES_DISABLED: 503, CHECKOUT_DISABLED: 503, ROLE_REQUIRED: 403, CANNOT_GRANT: 403, LAST_OWNER: 409, BUSINESS_LIMIT: 429, INVOICE_LIMIT: 429,
  LINK_LIMIT: 429, INVOICE_STATE: 409, INVOICE_CHANGED: 409, ISSUE_PROOF_REFUSED: 403, INVOICE_TAMPERED: 409, INVOICE_NOT_PAYABLE: 409,
  INVOICE_PAYING: 409, HOLD_LIMIT: 429, INVOICE_ADDRESS_CHANGED: 409, PAYMENT_NOT_FOUND: 404, PAYMENT_NOT_FOR_INVOICE: 409, PAYMENT_CONFLICT: 409,
  RESOLUTION_REFUSED: 409, REFUND_NOT_PROVEN: 409, GUEST_TRANSACTION_CHANGED: 409,
  EARLIER_APPROVAL_LIVE: 409, EARLIER_APPROVAL_APPLIED: 409, EARLIER_APPROVAL_UNCHECKED: 409, EARLIER_APPROVAL_UNREADABLE: 409,
  AGENT_BUSY: 409, RESTORE_NEEDED: 409, NOTHING_TO_WAKE: 409, WAKE_PENDING: 409,
  INTERNAL: 500,
  CURSOR_EXPIRED: 410, USERNAME_TAKEN: 409, USERNAME_WAIT: 409, USERNAME_ALREADY_SET: 409, CONFIRMATION_REQUIRED: 403, LOGIN_METHOD_TAKEN: 409, LOGIN_METHOD_STATE: 409, LAST_LOGIN_METHOD: 409, BLOCKED_BY_YOU: 409, CANNOT_MESSAGE: 403, REQUEST_LIMIT: 429,
};

export const statusOf = (code: ErrorCode): number => STATUS[code] ?? 400;

export const isPublicCode = (code: string): code is ErrorCode => (ERROR_CODES as readonly string[]).includes(code);

/** The sponsor's refusals that a member can understand or wait out. */
const SPONSOR: Record<string, "QUOTA_EXCEEDED" | "FEE_CEILING_EXCEEDED" | "RATE_LIMITED" | "SPONSOR_LOW"> = {
  SPONSOR_QUOTA_EXCEEDED: "QUOTA_EXCEEDED", FEE_CAP_EXCEEDED: "FEE_CEILING_EXCEEDED", SEQUENCE_LANE_BUSY: "RATE_LIMITED",
  SPONSOR_BALANCE_LOW: "SPONSOR_LOW", SPONSOR_BALANCE_UNKNOWN: "SPONSOR_LOW",
};

/** Such a refusal under its public code, with the internal one in `field`; any other error unchanged. */
export function sponsorRefusal(error: unknown): unknown {
  const code = error instanceof Refusal && Object.hasOwn(SPONSOR, error.code) ? SPONSOR[error.code] : undefined;
  return code ? new Refusal(code, { field: (error as Refusal).code }) : error;
}

/** A refusal with an unlisted code is an internal detail and is reported as INTERNAL. */
export function publicError(error: unknown): { code: ErrorCode; field?: string } {
  if (error instanceof Refusal && isPublicCode(error.code)) {
    const field = error.detail.field;
    return { code: error.code, ...(field && /^[A-Za-z0-9_.]{1,64}$/.test(field) ? { field } : {}) };
  }
  // The database's own guard: this member left between the check and the write (migration 0035).
  if ((error as { code?: unknown } | null)?.code === "SL001") return { code: "GROUP_NOT_FOUND" };
  // And this one: something tried to reach an account that has closed (migration 0044).
  if ((error as { code?: unknown } | null)?.code === "SL002") return { code: "RESOURCE_NOT_FOUND" };
  // A node that did not answer a read, after its one retry. No decision was made on it.
  if (unanswered(error)) return { code: "READ_UNAVAILABLE" };
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  if (status === 413) return { code: "BODY_TOO_LARGE" };
  if (status === 415) return { code: "UNSUPPORTED_MEDIA_TYPE" };
  if (typeof status === "number" && status >= 400 && status < 500) return { code: "REQUEST_INVALID" };
  return { code: "INTERNAL" };
}

/** What may be logged about a failure: no message, which can carry connection strings or request values. */
export function describeError(error: unknown): { name: string; code: string | undefined; at: string[] } {
  const e = error as { name?: string; code?: unknown; stack?: string; message?: unknown };
  // The stack starts with the message, whose lines may look like frames. Keep only what follows it.
  const stack = e?.stack ?? "";
  const message = typeof e?.message === "string" ? e.message : "";
  const start = message ? stack.indexOf(message) : 0;
  const frames = start < 0 ? "" : stack.slice(start + message.length);
  return {
    name: e?.name ?? typeof error,
    code: typeof e?.code === "string" ? e.code : undefined,
    at: frames.split("\n").filter((line) => line.trimStart().startsWith("at ")).slice(0, 5).map((line) => line.trim()),
  };
}
