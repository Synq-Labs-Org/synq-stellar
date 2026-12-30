/** Waking archived data: the member pays for it, at cost and never above 1.5 XLM. Browser-safe. */
import { z } from "zod";
import { preparedOperationSchema, submitSignatureRequestSchema } from "./dto.ts";

export const WAKE_MAX_STROOPS = 15_000_000n;

const stroops = z.string().regex(/^\d{1,9}$/);
const base64 = z.string().min(1).max(32_768).regex(/^[A-Za-z0-9+/]+={0,2}$/);

/** `needed` false: nothing is archived, so nothing is shown and nothing is charged. */
export const wakeQuoteSchema = z.object({
  needed: z.boolean(),
  /** What waking costs now, about. "0" when nothing is needed. */
  aboutStroops: stroops,
  /** What an account pays when it wakes them with its passkey: the above, and its payment's own fee. */
  accountStroops: stroops,
  maxStroops: stroops,
  /** The entries to be woken, as base64 ledger keys. */
  keys: z.array(base64).max(40),
  /** The member's linked wallet, which can pay the network itself; null if none. */
  wallet: z.string().nullable(),
  /** Whether their account can pay for it with their passkey. */
  passkey: z.boolean(),
  /** A payment or restore of theirs that may still land: its hash. Nothing more is paid while there is one. */
  pending: z.string().nullable(),
  /** The XLM their account holds, in stroops, so that what is missing can be said. */
  accountStroopsHeld: stroops,
});
/** A transaction from the member's own wallet holding one restore of exactly these entries. */
export const wakeWalletSchema = z.object({ transaction: base64, keys: z.array(base64).min(1).max(40), aboutStroops: stroops, maxStroops: stroops });
export const wakeWalletResultSchema = z.object({ status: z.enum(["AWAKE", "PENDING", "FAILED"]), txHash: z.string().nullable() });
/** What the member signs with their passkey: a payment of `payStroops` to `recipient`, which wakes the entries in the same transaction. */
export const wakePaymentSchema = z.object({
  operationId: z.uuid(), payStroops: stroops, maxStroops: stroops, recipient: z.string(), keys: z.array(base64).min(1).max(40),
  payAsset: z.enum(["XLM", "USDC"]), payAtoms: z.string(), signingPayload: z.string(), credentialId: z.string(), expiresAt: z.string(),
  rpId: preparedOperationSchema.shape.rpId, allowCredentials: preparedOperationSchema.shape.allowCredentials, authorization: preparedOperationSchema.shape.authorization,
});

export type WakeQuote = z.infer<typeof wakeQuoteSchema>;
export type WakeWallet = z.infer<typeof wakeWalletSchema>;
export type WakeWalletResult = z.infer<typeof wakeWalletResultSchema>;
export type WakePayment = z.infer<typeof wakePaymentSchema>;

const operation = { auth: "session", bounded: true, personal: true, notFound: "RESOURCE_NOT_FOUND", params: z.strictObject({ id: z.string().min(1).max(64) }) } as const;
/** `:id` is the member's own operation that was refused RESTORE_NEEDED, or for the last one, their payment's. */
export const wakeRoutes = {
  wakeQuote: { ...operation, method: "GET", path: "/v1/wake/:id", summary: "What waking the archived data behind a refused step costs, read from the ledger now", response: wakeQuoteSchema },
  wakeWallet: { ...operation, method: "POST", path: "/v1/wake/:id/wallet", summary: "A restore for the member's linked wallet to sign and pay", body: z.strictObject({}), response: wakeWalletSchema, replay: "rerun" },
  submitWakeWallet: { ...operation, method: "POST", path: "/v1/wake/:id/wallet/submit", summary: "Send the wallet's signed restore; the same bytes are never applied twice", body: z.strictObject({ transaction: base64 }), response: wakeWalletResultSchema, replay: "rerun" },
  wakePayment: { ...operation, method: "POST", path: "/v1/wake/:id/payment", summary: "A payment from the member's account that wakes the data in the same transaction", body: z.strictObject({}), response: wakePaymentSchema },
  submitWakePayment: { ...operation, method: "POST", path: "/v1/wake/:id/payment/submit", summary: "The member's passkey approval of that payment; sent once", body: submitSignatureRequestSchema, response: wakeWalletResultSchema },
} as const;
