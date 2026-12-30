/**
 * Records of the look-ups our code ran during a turn, never written by the model. An "I see no …" sentence may be shown
 * only when every look-up it needs ran for this group, finished whole, covered the full span, and is still fresh.
 */
export const LOOK_KINDS = [
  "GROUP_CASH",
  "GROUP_WAITING_WITHDRAWALS",
  "GROUP_DEBT",
  "GROUP_HISTORY",
  "GROUP_PROPOSED_RULES",
  "GROUP_RULE_SIGNATURES",
  "MY_UNFINISHED",
  "MY_REQUESTS",
  "MY_INVOICES",
] as const;
export type LookKind = (typeof LOOK_KINDS)[number];
export type LookScope = "ANY" | "AGENT" | "DEPOSITS" | "WITHDRAWALS" | "RULES" | "RECURRING";
export type LookStatus = "WHOLE" | "CUT" | "FAILED";

/** Look-ups older than this cannot back an "I see no …" sentence. */
export const LOOK_MAX_AGE_MS = 5 * 60_000;

export interface LookRecord {
  readonly kind: LookKind;
  readonly groupId: string | null;
  readonly span: "ALL" | "LIMITED";
  readonly scope?: LookScope;
  readonly status: LookStatus;
  readonly readAt: string;
  readonly count: number;
  readonly messages?: number;
}

export interface LookNeed {
  readonly kind: LookKind;
  readonly scope?: LookScope;
  readonly fullSpan?: boolean;
  /** True for account-level look-ups recorded with `groupId: null`, even inside a private question about a group. */
  readonly own?: boolean;
}
