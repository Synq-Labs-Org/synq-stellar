/** Wire shapes of money. They check the form; `atomsOf` in @sync-stellar/domain checks that the asset is the one meant. */
import { z } from "zod";
import { atomsSchema } from "./common.ts";

/** `stellar:<networkId>:<epoch>:<symbol>[-<issuer>]:<contract>:<decimals>`. */
export const assetIdSchema = z.string().regex(/^stellar:[0-9a-f]{64}:[A-Za-z0-9]{1,16}:[A-Za-z0-9]{1,12}(-G[A-Z2-7]{55})?:C[A-Z2-7]{55}:(0|[1-9][0-9]?)$/);

export const moneySchema = z.strictObject({ assetId: assetIdSchema, atoms: atomsSchema });
export const positiveMoneySchema = z.strictObject({ assetId: assetIdSchema, atoms: atomsSchema.refine((s) => s !== "0", "must be positive") });
export type MoneyDto = z.infer<typeof moneySchema>;

export const assetRefSchema = z.object({
  id: assetIdSchema,
  network: z.literal("STELLAR"),
  networkId: z.string().regex(/^[0-9a-f]{64}$/),
  epoch: z.string(),
  symbol: z.enum(["XLM", "USDC"]),
  kind: z.enum(["NATIVE", "STELLAR_ISSUED"]),
  issuer: z.string().regex(/^G[A-Z2-7]{55}$/).optional(),
  contract: z.string().regex(/^C[A-Z2-7]{55}$/),
  decimals: z.literal(7),
});
