/**
 * What a swap intent says beyond a payment's common terms: the pinned pool, the quote it came from and the bounds the
 * member agrees to. The amount given is `amountAtoms`; the pool, the minimum and the expiry are all signed.
 */
import { StrKey } from "@stellar/stellar-sdk";
import { atomsSchema, hex32Schema } from "@sync-stellar/schemas";
import { z } from "zod";

const positive = atomsSchema.refine((s) => s !== "0", "must be positive");
const whole = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const term = z.string().regex(/^[1-9][0-9]{0,38}$/);
/** Output atoms per input atom, exactly. */
const rateSchema = z.strictObject({ num: term, den: term });
const contract = z.string().refine((s) => StrKey.isValidContract(s), "not a contract address");

export const swapDetailSchema = z.strictObject({
  pool: contract,
  codeHash: hex32Schema,
  /** Of the pool's own answer to the estimate the terms were built from. */
  quoteDigest: hex32Schema,
  quotedLedger: whole,
  quotedOutputAtoms: positive,
  minOutputAtoms: positive,
  maxOutputAtoms: positive,
  slippageBps: z.number().int().min(0).max(500),
  createdAt: whole,
  /** Unix seconds, inclusive. The contract refuses the swap afterwards. */
  expiry: whole,
  reflectorRate: rateSchema,
  chainlinkRate: rateSchema,
  lowerBound: rateSchema,
  upperBound: rateSchema,
});
export type SwapDetail = z.infer<typeof swapDetailSchema>;
