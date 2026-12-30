/** Closing one's own account: what stands in the way, asking, waiting and keeping it after all. Browser-safe. */
import { z } from "zod";
import { timestampSchema } from "./common.ts";
import * as dto from "./dto.ts";
import type { RouteDef } from "./routes.ts";

/** How long a member has to change their mind. */
export const CLOSE_AFTER_DAYS = 7;

const asset = z.enum(["XLM", "USDC", "EURC"]);
const atoms = z.string().regex(/^[0-9]{1,39}$/);

/**
 * One thing that has to be finished first. MONEY: a balance in the member's wallet. GROUP: a chat they are still in.
 * GROUP_MONEY: something a group's vault still holds or owes them. GOAL_MONEY: money of theirs in a goal that has not paid. GOAL_PAYS_YOU: a full goal that has yet to pay them. MOVING: money of theirs, or on its way to them, that
 * has not finished. REQUEST: a payment request still open, either way. INVOICE: an invoice still open, or a payment on
 * one that nobody has decided about. BUSINESS: a business that other people are in and only they own.
 */
export const CLOSE_ITEMS = ["MONEY", "GROUP", "GROUP_MONEY", "GOAL_MONEY", "GOAL_PAYS_YOU", "MOVING", "REQUEST", "INVOICE", "BUSINESS"] as const;
export const closeItemSchema = z.strictObject({
  what: z.enum(CLOSE_ITEMS),
  /** The group, business or goal it is about. */
  id: z.string().max(64).optional(),
  name: z.string().max(80).optional(),
  asset: asset.optional(),
  amountAtoms: atoms.optional(),
  /** When a full goal's givers may take theirs back, if it has not paid by then. */
  until: timestampSchema.optional(),
});
export type CloseItem = z.infer<typeof closeItemSchema>;

/** Money that stays behind: too little to be worth its fee, or frozen by its issuer. Each is named and accepted. */
export const closeLeftoverSchema = z.strictObject({ asset, address: z.string().regex(/^C[A-Z2-7]{55}$/), amountAtoms: atoms });
export type CloseLeftover = z.infer<typeof closeLeftoverSchema>;

/** A goal that pays the person closing and does not stand in the way: it takes no more money once they have closed. */
export const closeStoppingSchema = z.strictObject({ id: z.string().max(64), name: z.string().max(80), full: z.boolean() });

export const closeCheckSchema = z.object({
  open: z.array(closeItemSchema), leftovers: z.array(closeLeftoverSchema), stopping: z.array(closeStoppingSchema).optional(),
});
export type CloseCheck = z.infer<typeof closeCheckSchema>;

export const closingStatusSchema = z.object({
  /** False where closing is switched off. A closing already waiting can still be cancelled. */
  enabled: z.boolean(),
  closure: z.object({ askedAt: timestampSchema, closesAt: timestampSchema, eraseMessages: z.boolean() }).nullable(),
  /** The last asking ran its week and closed nothing, because something was open by then. */
  refused: z.boolean(),
  confirmWith: z.array(z.enum(["PASSKEY", "WALLET", "EMAIL"])),
  /** Every working passkey was added too recently to approve this. */
  passkeyTooNew: z.boolean(),
});
export type ClosingStatus = z.infer<typeof closingStatusSchema>;

export const askCloseRequestSchema = z.strictObject({
  eraseMessages: z.boolean(),
  understood: z.literal(true),
  leftovers: z.array(closeLeftoverSchema).max(20),
});
export type AskCloseRequest = z.infer<typeof askCloseRequestSchema>;

export const askCloseResponseSchema = z.object({
  status: closingStatusSchema,
  /** Null when it was asked for. Otherwise what stood in the way, and the approval was not used. */
  check: closeCheckSchema.nullable(),
});
export type AskCloseResponse = z.infer<typeof askCloseResponseSchema>;

export const closingRoutes = {
  closingStatus: { method: "GET", path: "/v1/me/closing", summary: "Whether the account is waiting to close", auth: "session", response: closingStatusSchema },
  closingCheck: { method: "GET", path: "/v1/me/closing/check", summary: "What has to be finished before the account can close", auth: "session", response: closeCheckSchema },
  askClose: { method: "POST", path: "/v1/me/closing", summary: "Ask for the account to close in seven days", auth: "session", body: askCloseRequestSchema, response: askCloseResponseSchema, replay: "rerun" },
  keepAccount: { method: "DELETE", path: "/v1/me/closing", summary: "Keep the account after all", auth: "session", body: dto.emptySchema, response: closingStatusSchema, replay: "rerun" },
} as const satisfies Record<string, RouteDef>;
