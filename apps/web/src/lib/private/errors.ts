/** Every way an action can fail, as a code. No screen is given a sentence, and no code carries a secret. */
export const PRIVATE_ERRORS = [
  "OFFLINE", "SERVER_REFUSED", "SERVER_ANSWER_WRONG", "LEDGER_UNREADABLE", "WRONG_POOL", "WRONG_NETWORK", "PROVER_FAILED", "STORAGE_FAILED",
  "NOT_TURNED_ON", "RECOVERY_WORD_COUNT", "RECOVERY_UNKNOWN_WORD", "RECOVERY_CHECKSUM", "NO_ACCOUNT",
  "AMOUNT_BAD", "NOT_ENOUGH", "WAITING_FOR_PENDING", "ADDRESS_BAD", "PAY_INS_OFF",
  "SIGN_CANCELLED", "SIGN_REFUSED", "CONFIRMATION_REQUIRED", "LIMIT_REACHED",
  "EXPIRED", "FAILED_ON_LEDGER", "SPENT_ELSEWHERE", "INTERRUPTED",
  "NO_RECEIVING_KEY", "RECEIVING_KEY_BAD", "CONTACT_KEY_CHANGED",
  "QUOTE_EXPIRED", "SWAP_OFF", "TRADER_SHORT",
  "ADDRESSES_OFF", "GROUP_UNSUPPORTED", "GROUP_ADDRESS_FIXED", "GROUP_REFUSED", "GROUP_CANNOT_PAY_NOW", "LENDING_CANNOT_PAY_NOW", "WRONG_WORDS", "CALL_UNDER_WAY", "OUTCOME_UNKNOWN",
  // Paying a private request, and proving a payment.
  "ALREADY_PAID", "REQUEST_BEING_PAID", "REQUEST_CLOSED", "REQUEST_UNREADABLE", "NO_OPENING",
  "UNKNOWN",
] as const;
export type PrivateErrorCode = (typeof PRIVATE_ERRORS)[number];
export interface PrivateError {
  code: PrivateErrorCode;
  /** RECOVERY_UNKNOWN_WORD: which word, from 1. */
  place?: number;
}

export class PrivateFailure extends Error {
  readonly code: PrivateErrorCode;
  readonly place: number | undefined;
  constructor(code: PrivateErrorCode, place?: number) {
    super(code);
    this.code = code;
    this.place = place;
  }
}
export const fail = (code: PrivateErrorCode): never => { throw new PrivateFailure(code); };

const REFUSALS: Readonly<Record<string, PrivateErrorCode>> = {
  RECOVERY_WORD_COUNT: "RECOVERY_WORD_COUNT", RECOVERY_UNKNOWN_WORD: "RECOVERY_UNKNOWN_WORD", RECOVERY_CHECKSUM: "RECOVERY_CHECKSUM",
  AMOUNT_BAD: "AMOUNT_BAD", NOT_ENOUGH: "NOT_ENOUGH", WAITING_FOR_PENDING: "WAITING_FOR_PENDING", RECEIVING_KEY_BAD: "RECEIVING_KEY_BAD",
  NOTES_WRONG: "SERVER_ANSWER_WRONG", NOTES_CONFLICT: "SERVER_ANSWER_WRONG", NOTES_INCOMPLETE: "SERVER_ANSWER_WRONG",
  LEDGER_BEHIND: "LEDGER_UNREADABLE", POOL_BUSY: "LEDGER_UNREADABLE", READ_FAILED: "LEDGER_UNREADABLE",
  NETWORK_MISMATCH: "WRONG_NETWORK", PROOF_INVALID: "PROVER_FAILED", PROOF_NOT_AS_ASKED: "PROVER_FAILED",
  QUOTE_EXPIRED: "QUOTE_EXPIRED", QUOTE_WRONG_NOTE: "SERVER_ANSWER_WRONG", QUOTE_WRONG_DEMAND: "SERVER_ANSWER_WRONG",
  QUOTE_PAYS_OUT: "SERVER_ANSWER_WRONG", QUOTE_TOO_LONG: "SERVER_ANSWER_WRONG", QUOTE_UNREADABLE: "SERVER_ANSWER_WRONG",
};
/** The server's refusal codes (lib/api.ts) that mean something of their own here. */
const SERVER: Readonly<Record<string, PrivateErrorCode>> = {
  NETWORK: "OFFLINE", TIMEOUT: "OFFLINE", UNREACHABLE: "SERVER_ANSWER_WRONG", CONFIRMATION_REQUIRED: "CONFIRMATION_REQUIRED",
  QUOTA_EXCEEDED: "LIMIT_REACHED", RATE_LIMITED: "LIMIT_REACHED", PAYMENT_EXPIRED: "EXPIRED", NOT_ENOUGH_FUNDS: "TRADER_SHORT",
  REQUEST_PAYING: "REQUEST_BEING_PAID", REQUEST_NOT_OPEN: "REQUEST_CLOSED", REQUEST_NOT_PAYABLE: "REQUEST_CLOSED",
  AMOUNT_OUT_OF_RANGE: "AMOUNT_BAD", MEMBER_ACCOUNT_MISSING: "NO_ACCOUNT", ACCOUNT_NOT_VERIFIED: "NO_ACCOUNT",
};

export function codeOf(error: unknown): PrivateError {
  if (error instanceof PrivateFailure) return { code: error.code, ...(error.place === undefined ? {} : { place: error.place }) };
  const e = error as { name?: string; message?: string; code?: unknown; status?: unknown; detail?: { place?: string } };
  if (e?.name === "NotAllowedError" || e?.name === "AbortError" || e?.message === "PASSKEY_CANCELLED" || e?.message === "WALLET_REFUSED") return { code: "SIGN_CANCELLED" };
  if (e?.message?.startsWith("PAYLOAD_MISMATCH") || e?.message?.startsWith("GROUP_MISMATCH")) return { code: "SIGN_REFUSED" };
  if (typeof e?.code === "string") {
    const found = REFUSALS[e.code] ?? SERVER[e.code];
    if (found) return { code: found, ...(e.detail?.place ? { place: Number(e.detail.place) } : {}) };
    if (typeof e.status === "number") return { code: "SERVER_REFUSED" };
  }
  // The network's own node is read from this page too, and what it throws without a connection carries no code of ours.
  if ((typeof navigator !== "undefined" && navigator.onLine === false) || /failed to fetch|network ?error|load failed/i.test(e?.message ?? "")) return { code: "OFFLINE" };
  return { code: "UNKNOWN" };
}
