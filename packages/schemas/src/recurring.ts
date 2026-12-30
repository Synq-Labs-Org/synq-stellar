/**
 * Recurring buys: the exact terms a member proposes, their hash, and the passkey challenge each member signs for them.
 * Browser-safe. The web client computes the hash and the challenge itself from the terms it shows, and never signs a
 * challenge the server sent: so this screen cannot be made to produce a signature over anything else.
 */
import { z } from "zod";
import { addressSchema, atomsSchema, base64UrlSchema, hex32Schema, timestampSchema, uuidSchema } from "./common.ts";

export const recurringTermsSchema = z.strictObject({
  version: z.literal(1),
  id: uuidSchema,
  groupId: uuidSchema,
  networkId: hex32Schema,
  vault: addressSchema,
  mandateHash: hex32Schema,
  epoch: z.number().int().nonnegative(),
  venue: addressSchema,
  venueWasmHash: hex32Schema,
  token: addressSchema,
  tokenSymbol: z.string().regex(/^[A-Za-z0-9]{1,12}$/),
  tokenDecimals: z.number().int().min(0).max(18),
  liquidity: z.enum(["developer-controlled", "official"]),
  amountPerPurchaseAtoms: atomsSchema,
  periodSecs: z.number().int().positive(),
  purchases: z.number().int().positive(),
  budgetAtoms: atomsSchema,
  /** Largest shortfall against the oracle price, pool fee included. */
  maxSlippageBps: z.number().int().positive(),
  /** Unix seconds. No purchase starts after it. */
  endsAt: z.number().int().positive(),
  /** The members who must all approve. A join or a leave ends the schedule. */
  members: z.array(uuidSchema).min(1).max(16),
});
export type RecurringTerms = z.infer<typeof recurringTermsSchema>;

export const proposeRecurringRequestSchema = z.strictObject({
  venue: addressSchema,
  amountPerPurchaseAtoms: atomsSchema,
  periodSecs: z.number().int().positive(),
  purchases: z.number().int().min(1).max(200),
  budgetAtoms: atomsSchema,
  maxSlippageBps: z.number().int().min(1).max(10_000),
  endsAt: z.number().int().positive(),
});
export type ProposeRecurringRequest = z.infer<typeof proposeRecurringRequestSchema>;

export const approveRecurringRequestSchema = z.strictObject({
  termsHash: hex32Schema,
  credentialId: base64UrlSchema,
  clientDataJSON: base64UrlSchema,
  authenticatorData: base64UrlSchema,
  signature: base64UrlSchema,
});
export type ApproveRecurringRequest = z.infer<typeof approveRecurringRequestSchema>;

export const RECURRING_STATUSES = ["PROPOSED", "ACTIVE", "STOPPED", "CANCELLED", "COMPLETED", "EXPIRED"] as const;

export const recurringBuySchema = z.object({
  id: uuidSchema,
  groupId: uuidSchema,
  termsHash: hex32Schema,
  terms: recurringTermsSchema,
  status: z.enum(RECURRING_STATUSES),
  reason: z.string().nullable(),
  proposedBy: uuidSchema,
  createdAt: timestampSchema,
  approvedBy: z.array(uuidSchema),
  /** Base atoms bought or possibly bought. */
  spentAtoms: atomsSchema,
  nextOpensAt: z.number().int().nullable(),
  history: z.array(z.object({
    slot: z.number().int().nonnegative(),
    state: z.enum(["CLAIMED", "FILLED", "FAILED", "SKIPPED"]),
    receivedAtoms: atomsSchema.nullable(),
    reason: z.string().nullable(),
    txHash: hex32Schema.nullable(),
  })),
});
export type RecurringBuy = z.infer<typeof recurringBuySchema>;

export const recurringListSchema = z.object({
  buys: z.array(recurringBuySchema),
  /** What may be proposed now, or why nothing may be. */
  offer: z.object({
    venue: addressSchema, tokenSymbol: z.string(), tokenDecimals: z.number().int(), liquidity: z.enum(["developer-controlled", "official"]),
    maxAmountAtoms: atomsSchema, maxBudgetAtoms: atomsSchema, maxSlippageBps: z.number().int(), minPeriodSecs: z.number().int(), latestEndsAt: z.number().int(),
  }).nullable(),
  refused: z.string().nullable(),
});
export type RecurringList = z.infer<typeof recurringListSchema>;

const sha256Hex = async (text: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** SHA-256 over the terms with their keys sorted. */
export function recurringTermsHash(terms: RecurringTerms): Promise<string> {
  const sorted = Object.fromEntries(Object.entries(recurringTermsSchema.parse(terms)).sort(([a], [b]) => (a < b ? -1 : 1)));
  return sha256Hex(`sync-stellar/recurring-buy-terms/v1\n${JSON.stringify(sorted)}`);
}

/**
 * The WebAuthn challenge of one member's approval, base64url. It starts from a fixed text, while the digest an account
 * accepts on chain is over XDR: an approval here is never an authorization of anything on chain.
 */
export async function recurringChallenge(userId: string, termsHash: string): Promise<string> {
  const hex = await sha256Hex(`sync-stellar/recurring-buy-approval/v1\n${userId}\n${termsHash}`);
  const bytes = Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
