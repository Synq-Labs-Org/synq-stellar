/**
 * The exit check: a rehearsal of "take everything out" for every holder of a group's vault, against the live test
 * network. Nothing is signed or sent, and it says nothing about later. Browser-safe.
 */
import { z } from "zod";
import { atomsSchema, timestampSchema, uuidSchema } from "./common.ts";

export const EXIT_STATES = ["CAN_LEAVE", "CANNOT_LEAVE", "NOTHING_IN", "NOT_CHECKED"] as const;
/** Every way a rehearsal can find that a member could not leave through the app. A closed list. */
export const EXIT_REASONS = [
  "WITHDRAWAL_QUEUED", "POOL_CANNOT_PAY", "NO_PASSKEY_RULE", "FEE_OVER_CEILING", "PAYER_UNAVAILABLE", "ENTRY_ARCHIVED", "WRONG_CODE", "WORTH_NOTHING",
] as const;
/** Why nothing can be said either way. */
export const EXIT_UNCHECKED = [
  "NOT_YET", "NODE_UNAVAILABLE", "CHANGED_WHILE_READING", "TIMED_OUT", "CALL_LIMIT", "UNKNOWN_ANSWER", "ACCOUNT_ARCHIVED", "FEE_NEAR_CEILING",
] as const;
export const EXIT_WARNINGS = ["ENTRY_ENDS_SOON"] as const;
/** What no rehearsal can show. Never reported as passed. */
export const EXIT_NOT_PROVEN = ["PASSKEY_IN_HAND", "ACCEPTED_LATER", "ALL_AT_ONCE", "SIGNED_FEE", "SPONSOR_DAILY_ROOM"] as const;

const state = z.enum(EXIT_STATES);
const why = z.enum(EXIT_UNCHECKED);

export const exitMineSchema = z.object({
  state,
  reasons: z.array(z.enum(EXIT_REASONS)),
  why: why.nullable(),
  /** What taking everything out would pay now. Null is not read. */
  amounts: z.object({ usdcAtoms: atomsSchema, xlmAtoms: atomsSchema }).nullable(),
  sharesAtoms: atomsSchema.nullable(),
  lockedSharesAtoms: atomsSchema.nullable(),
  ledger: z.number().int().positive().nullable(),
  warnings: z.array(z.enum(EXIT_WARNINGS)),
});

export const exitCheckSchema = z.object({
  status: z.enum(["OFF", "NO_VAULT", "OLDER_VAULT", "ON"]),
  checking: z.boolean(),
  canAskAt: timestampSchema.nullable(),
  result: z.object({
    checkedAt: timestampSchema,
    old: z.boolean(),
    failed: why.nullable(),
    members: z.array(z.object({ userId: uuidSchema.nullable(), me: z.boolean(), state })),
    mine: exitMineSchema.nullable(),
  }).nullable(),
  notProven: z.array(z.enum(EXIT_NOT_PROVEN)),
});

const exit = {
  auth: "session", group: true, notFound: "GROUP_NOT_FOUND", params: z.strictObject({ id: z.string().min(1).max(64) }),
  path: "/v1/groups/:id/exit-check", response: exitCheckSchema,
} as const;
export const exitCheckRoutes = {
  exitCheck: { ...exit, method: "GET", summary: "The last rehearsal of leaving: nothing was signed or sent" },
  askExitCheck: { ...exit, method: "POST", summary: "Ask for a new rehearsal, at most once in five minutes for a group", body: z.strictObject({}), replay: "rerun" },
} as const;

export type ExitState = (typeof EXIT_STATES)[number];
export type ExitReason = (typeof EXIT_REASONS)[number];
export type ExitUnchecked = (typeof EXIT_UNCHECKED)[number];
export type ExitWarning = (typeof EXIT_WARNINGS)[number];
export type ExitCheck = z.infer<typeof exitCheckSchema>;
