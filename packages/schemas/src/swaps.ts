/**
 * The swap API: a member exchanging XLM and USDC in their own account, as its own step with its own approval. Amounts are
 * strings of atoms. Everything the approval covers is in the answer, so that the browser can compare it field by field.
 */
import { z } from "zod";
import { atomsSchema, hex32Schema, timestampSchema } from "./common.ts";
import { PAYMENT_ACTIONS, PAYMENT_STATES, paymentSignerSchema } from "./payments.ts";

const contract = z.string().regex(/^C[A-Z2-7]{55}$/);
const address = z.string().regex(/^[GC][A-Z2-7]{55}$/);
const positive = atomsSchema.refine((s) => s !== "0", "must be positive");
const coin = z.enum(["XLM", "USDC"]);
const money = z.object({ asset: coin, atoms: atomsSchema });
/** Output atoms per input atom. */
const rate = z.object({ num: z.string().regex(/^[1-9][0-9]{0,38}$/), den: z.string().regex(/^[1-9][0-9]{0,38}$/) });

/** What is bought is the other of the two coins. */
/**
 * The swap contract on testnet, from contracts/asset-swap/README.md, and everything it was built with. The server signs
 * nothing until the chain shows the same code and settings; the screen pins the same values.
 */
export const TESTNET_SWAP = {
  contract: "CDHBFDHLJOSQ74ZWM6FM7UVNJG3RTIL44WZVGZOLB54FOQYQW37AXF2E",
  wasmHash: "27f154218240a9c155848d91a65724bcf2085dd37e0921c099ce5b60dd1b79bf",
  pool: "CAQ2BULFOKLF6676LGFYRZ6RQK2QCCHZOW5K7UJEXZOJ5RGECDUAITGL",
  poolCodeHash: "9d0df191ce4e20e511aeec7e9d64f7570ae0220f39db1158857b7de7689173ff",
  /** The pool's token 0 and token 1. */
  usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  xlm: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  feeRecipient: "GCX47465Z2S2V32NIJX7BGWYOAGVR25URYDU3U6F6LPZKWLCJ2G77T7H",
  feeCaps: { USDC: "10000000", XLM: "50000000" },
} as const;

export const createSwapRequestSchema = z.strictObject({
  sell: coin,
  amountAtoms: positive,
  /** How far below the quote the member accepts, in basis points. */
  slippageBps: z.number().int().min(0).max(500),
  /** The coin the network fee is paid in, held before the swap. */
  feeAsset: coin,
  /** The most the member agrees to pay in fees. A higher quote is refused. */
  maxFeeAtoms: atomsSchema,
});

export const swapAvailabilitySchema = z.object({
  status: z.enum(["ENABLED", "DISABLED", "UNAVAILABLE"]),
  /** A code saying why not, or null. */
  reason: z.string().nullable(),
  pool: contract,
  contract: contract.nullable(),
  feeRecipient: address.nullable(),
});

export const swapSchema = z.object({
  id: hex32Schema,
  state: z.enum(PAYMENT_STATES),
  reason: z.string().nullable(),
  /** The member's own account: it gives and it receives. */
  account: contract,
  contract,
  pool: contract,
  sell: coin,
  buy: coin,
  amountAtoms: atomsSchema,
  quotedOutputAtoms: atomsSchema,
  minOutputAtoms: atomsSchema,
  maxOutputAtoms: atomsSchema,
  slippageBps: z.number().int(),
  /** Set once quoted. Paid on top of the amount. */
  fee: money.nullable(),
  feeRecipient: address.nullable(),
  /** Everything that leaves the account, per coin: the amount and the fee. */
  totalLeaving: z.array(money),
  /** The quoted price and the two sources it was checked against, all in coin bought per coin sold. */
  price: z.object({ quoted: rate, reflector: rate, chainlink: rate }),
  /** After this the contract refuses it. */
  expiresAt: timestampSchema,
  createdAt: timestampSchema,
  /** What arrived, only once the finished transaction was checked. */
  receivedAtoms: atomsSchema.nullable(),
  txHash: hex32Schema.nullable(),
  closed: z.boolean(),
  next: z.array(z.enum(PAYMENT_ACTIONS)),
});
export const swapListSchema = z.object({ swaps: z.array(swapSchema) });

export const swapSigningPayloadSchema = z.object({
  swapId: hex32Schema,
  intentHash: hex32Schema,
  networkPassphrase: z.string(),
  expiresAt: timestampSchema,
  expiresLedger: z.number().int().positive(),
  signers: z.array(paymentSignerSchema).length(1),
});

export type CreateSwapRequest = z.infer<typeof createSwapRequestSchema>;
export type SwapAvailability = z.infer<typeof swapAvailabilitySchema>;
export type SwapDto = z.infer<typeof swapSchema>;
export type SwapList = z.infer<typeof swapListSchema>;
export type SwapSigningPayload = z.infer<typeof swapSigningPayloadSchema>;
