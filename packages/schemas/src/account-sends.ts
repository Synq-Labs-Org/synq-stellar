/**
 * Money leaving the member's own passkey account for a coin the payment router does not move, today EURC: the token's
 * own `transfer`, signed with their passkey, the network fee paid as for every call that account signs.
 */
import { z } from "zod";
import { atomsSchema, base64UrlSchema, hex32Schema, timestampSchema, transactionSchema, uuidSchema } from "./common.ts";
import { invocationSchema, signingAuthorizationSchema } from "./dto.ts";

/** A classic account or a contract. The server says which of them may be paid. */
const address = z.string().regex(/^[GC][A-Z2-7]{55}$/);

export const createAccountSendRequestSchema = z.strictObject({
  payee: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("PERSON"), personId: uuidSchema }),
    z.strictObject({ type: z.literal("ADDRESS"), address }),
  ]),
  /** XLM and USDC leave through the payment routes. */
  asset: z.literal("EURC"),
  amountAtoms: atomsSchema.refine((s) => s !== "0", "must be positive"),
});

export const accountSendSchema = z.object({
  id: uuidSchema,
  /** PREPARED waits for the passkey. PENDING and UNKNOWN may still land, so nothing is sent again. */
  state: z.enum(["PREPARED", "PENDING", "CONFIRMED", "FAILED", "EXPIRED", "UNKNOWN"]),
  source: address,
  destination: address,
  personId: uuidSchema.nullable(),
  asset: z.literal("EURC"),
  amountAtoms: atomsSchema,
  expiresAt: timestampSchema,
  transaction: transactionSchema.nullable(),
  /** While PREPARED: what the passkey is asked to sign. The browser checks it against what was typed. */
  approval: z.object({
    networkId: hex32Schema,
    invocation: invocationSchema,
    signingPayload: base64UrlSchema,
    expiresAt: timestampSchema,
    credentialId: base64UrlSchema,
    rpId: z.string(),
    allowCredentials: z.array(z.object({ type: z.literal("public-key"), id: base64UrlSchema })),
    authorization: signingAuthorizationSchema,
  }).nullable(),
});

export type CreateAccountSendRequest = z.infer<typeof createAccountSendRequestSchema>;
export type AccountSendDto = z.infer<typeof accountSendSchema>;
