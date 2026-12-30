/** Wallet bindings, funding-source linking and the asset registry. */
import { z } from "zod";
import { hex32Schema, timestampSchema, uuidSchema } from "./common.ts";
import { assetRefSchema } from "./money.ts";

export const linkMethodSchema = z.enum(["SEP53_MESSAGE", "SEP10_TRANSACTION"]);
const classicAddress = z.string().regex(/^G[A-Z2-7]{55}$/);
const passphrase = z.string().min(1).max(100);

export const linkChallengeRequestSchema = z.strictObject({ address: classicAddress, method: linkMethodSchema, networkPassphrase: passphrase });
export const linkChallengeSchema = z.object({
  challengeId: uuidSchema, method: linkMethodSchema, payload: z.string(), networkPassphrase: passphrase, expiresAt: timestampSchema,
});
export const linkVerifyRequestSchema = z.strictObject({
  challengeId: z.string().max(64), networkPassphrase: passphrase,
  /** A SEP-53 signature, base64 or hex. */
  signature: z.string().min(1).max(200).optional(),
  /** The signed envelope of a transaction challenge. */
  transaction: z.string().min(1).max(8192).optional(),
});
export const linkedWalletSchema = z.object({
  id: uuidSchema, address: classicAddress, status: z.enum(["VERIFIED", "NOT_VERIFIED", "REVOKED"]), method: linkMethodSchema,
  capabilities: z.array(z.enum(["FUNDING_SOURCE"])), verifiedAt: timestampSchema,
});
export const myWalletsSchema = z.object({
  networkId: hex32Schema,
  /** The member's smart account as checked now, or null before there is one. Only VERIFIED may be used for money. */
  account: z.object({
    address: z.string().regex(/^C[A-Z2-7]{55}$/),
    status: z.enum(["VERIFIED", "NOT_VERIFIED", "UNCHECKED"]),
    reason: z.string().nullable(),
    checkedAt: timestampSchema,
  }).nullable(),
  linked: z.array(linkedWalletSchema),
});
export const assetRegistrySchema = z.object({ version: z.number().int().positive(), assets: z.array(assetRefSchema) });

export type LinkChallengeRequest = z.infer<typeof linkChallengeRequestSchema>;
export type LinkChallengeDto = z.infer<typeof linkChallengeSchema>;
export type LinkVerifyRequest = z.infer<typeof linkVerifyRequestSchema>;
export type LinkedWalletDto = z.infer<typeof linkedWalletSchema>;
export type MyWallets = z.infer<typeof myWalletsSchema>;
export type AssetRegistry = z.infer<typeof assetRegistrySchema>;
