/**
 * Private payments: a pool that holds sealed notes. Everything here is for the test network. The server is sent only what
 * the ledger will show, or what is sealed; a wallet's recovery code and spending keys never leave the device.
 * 32-byte values are 64 lower-case hex characters, most significant byte first. Amounts are decimal strings. Browser-safe.
 */
import { z } from "zod";
import { addressSchema, base64UrlSchema, hex32Schema, timestampSchema, transactionSchema, uuidSchema } from "./common.ts";

/** The BLS12-381 scalar field. A hash input or note number must be below it, or the contract refuses it. */
export const PRIVATE_FIELD = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;
export const PRIVATE_ASSETS = [{ id: 1, symbol: "XLM" }, { id: 2, symbol: "TEST_DOLLAR" }] as const;
export const PRIVATE_DEPTH = 20;
export const PRIVATE_NOTES_PAGE = 256;

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const field = hex32Schema.refine((v) => !/^[0-9a-f]{64}$/.test(v) || BigInt(`0x${v}`) < PRIVATE_FIELD, "not below the field size");
const sealed = hex(176);
const u64 = z.string().regex(/^(0|[1-9][0-9]{0,19})$/).refine((v) => !/^[0-9]+$/.test(v) || BigInt(v) < 1n << 64n, "exceeds u64");
const amount = u64.refine((v) => v !== "0", "zero");
const asset = z.union([z.literal(1), z.literal(2)]);
const seconds = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const contract = z.string().regex(/^C[A-Z2-7]{55}$/);
const account = z.string().regex(/^G[A-Z2-7]{55}$/);

export const privateSideSchema = z.strictObject({
  recipient: addressSchema.nullable(),
  relayer: addressSchema.nullable(),
  fee: u64,
  /** Unix seconds of ledger time. */
  deadline: seconds,
  sealed: z.array(sealed).length(2),
  requireLeaf: field.nullable(),
});

export const privateSpendSchema = z.strictObject({
  proof: z.strictObject({ a: hex(96), b: hex(192), c: hex(96) }),
  /** root, nf1, nf2, cm1, cm2, pub_out, pub_asset. */
  inputs: z.array(field).length(7),
  side: privateSideSchema,
});

export const privateOpenExitSchema = z.strictObject({
  asset, amount, rho: field, position: z.number().int().min(0).max(2 ** PRIVATE_DEPTH - 1), path: z.array(field).length(PRIVATE_DEPTH),
  nk: field, pkHash: field, exitPk: hex32Schema, to: addressSchema, signature: hex(64),
});

export const privateRelayRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("TRANSACT"), pool: contract, spend: privateSpendSchema }),
  z.strictObject({ kind: z.literal("OPEN_EXIT"), pool: contract, exit: privateOpenExitSchema }),
]);

/**
 * CONFIRMED: this transaction is in the ledger. SPENT: its notes are spent, and whether by this transaction can no longer
 * be read. PENDING: ask again with the same body; nothing is sent twice. FAILED and EXPIRED: it did nothing.
 * UNKNOWN: it can no longer be applied, and whether it was is not readable.
 */
export const PRIVATE_SEND_STATES = ["PENDING", "CONFIRMED", "SPENT", "FAILED", "EXPIRED", "UNKNOWN"] as const;
export const privateSendSchema = z.object({ state: z.enum(PRIVATE_SEND_STATES), txHash: hex32Schema });

export const privateConfigSchema = z.object({
  network: z.literal("TESTNET"),
  pool: contract,
  wasmHash: hex32Schema,
  verifyingKeyHash: hex32Schema,
  assets: z.array(z.object({ id: asset, symbol: z.enum(["XLM", "TEST_DOLLAR"]), contract, maxPayIn: amount, maxTotal: amount })),
  relayer: z.object({ address: account, feeAtoms: z.literal("0") }),
  swap: z.object({
    on: z.boolean(),
    /** A fixed price for testing, not a market rate. */
    label: z.string(),
    price: z.object({ testDollarAtoms: amount, xlmAtoms: amount }),
    rounding: z.string(),
    quoteSeconds: z.number().int().positive(),
  }),
  payInOn: z.boolean(),
  oneTimeAddressesOn: z.boolean(),
  /** Plain facts for the screens: who can see what. */
  facts: z.object({
    ledger: z.array(z.string()), relayer: z.array(z.string()), trader: z.array(z.string()), notice: z.string(), openExit: z.string(), oneTimeAddress: z.string(),
  }),
});

export const privateNotesSchema = z.object({
  from: z.number().int().min(0),
  /** How many notes the pool holds, and the root of exactly those. */
  count: z.number().int().min(0),
  root: hex32Schema,
  notes: z.array(z.object({ position: z.number().int().min(0), leaf: hex32Schema, sealed })),
});

const passkeyProof = z.strictObject({
  kind: z.literal("PASSKEY"), credentialId: base64UrlSchema, clientDataJSON: base64UrlSchema, authenticatorData: base64UrlSchema, signature: base64UrlSchema,
});
/** An outside wallet's SEP-53 signature of the base64 of the same bytes. */
const walletProof = z.strictObject({ kind: z.literal("WALLET"), address: account, signature: z.string().min(1).max(200) });
export const privateKeyProofSchema = z.discriminatedUnion("kind", [passkeyProof, walletProof]);

export const putPrivateReceivingKeySchema = z.strictObject({ owner: field, viewPublic: hex32Schema, proof: privateKeyProofSchema });
/** The reader checks `proof` against `account` on the ledger before paying to it. */
export const privateReceivingKeySchema = z.object({ account: addressSchema, owner: hex32Schema, viewPublic: hex32Schema, proof: privateKeyProofSchema });
export const myPrivateReceivingKeySchema = z.object({ key: privateReceivingKeySchema.nullable() });

export const privatePayInRequestSchema = z.strictObject({ asset, amountAtoms: amount, oc: field, sealed, credentialId: base64UrlSchema.optional() });
export const privatePayInSchema = z.object({
  operationId: uuidSchema,
  contract, token: contract, amountAtoms: amount,
  signingPayload: base64UrlSchema,
  expiresAt: timestampSchema,
  credentialId: base64UrlSchema,
  rpId: z.string(),
  allowCredentials: z.array(z.object({ type: z.literal("public-key"), id: base64UrlSchema })),
  authorization: z.object({ unsignedEntry: z.string(), networkPassphrase: z.string(), contextRuleIds: z.array(z.number().int().min(0)) }),
});
export const submitPrivatePayInSchema = z.strictObject({
  operationId: uuidSchema, credentialId: base64UrlSchema, clientDataJSON: base64UrlSchema, authenticatorData: base64UrlSchema, signature: base64UrlSchema,
});
export const privatePayInResultSchema = z.object({ operationId: uuidSchema, transaction: transactionSchema });

export const privateSwapQuoteRequestSchema = z.strictObject({
  giveAsset: asset, giveAtoms: amount, getAsset: asset,
  /** The note the asker is to get: its owner commitment and the message sealed to the asker. */
  oc: field, sealed,
});
export const privateSwapQuoteSchema = z.object({
  quoteId: uuidSchema,
  giveAtoms: amount,
  getAtoms: amount,
  /** Where the asker's note for the trader goes: a payment to `owner` and `viewPublic` with exactly this `rho`. */
  trader: z.object({ owner: hex32Schema, viewPublic: hex32Schema, rho: hex32Schema, oc: hex32Schema }),
  /** The leaf the asker's spend must make (the trader's note) and the one it must demand (the asker's note). */
  makeLeaf: hex32Schema,
  requireLeaf: hex32Schema,
  /** The latest deadline the asker's spend may carry, in unix seconds of ledger time. */
  deadline: seconds,
});
export const privateSwapRequestSchema = z.strictObject({ quoteId: uuidSchema, pool: contract, spend: privateSpendSchema });

/** A new account made from the recovery code, its reserve paid by the relayer. `dollar` adds the test dollar's trustline. */
export const privateAddressRequestSchema = z.strictObject({ publicKey: account, dollar: z.boolean() });
export const privateAddressPreparedSchema = z.object({
  transaction: z.string(), txHash: hex32Schema, relayer: account, sequence: z.string().regex(/^[1-9][0-9]{0,18}$/), maxTime: seconds,
});
/** The new key's signature over the hash of the transaction the same fields give. */
export const privateAddressSubmitSchema = z.strictObject({
  publicKey: account, dollar: z.boolean(), sequence: z.string().regex(/^[1-9][0-9]{0,18}$/), maxTime: seconds, signature: hex(64),
});

/** The closed list of what the relayer sends for a one-time address. */
export const privateAddressCallSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("PAY_IN"), asset, amountAtoms: amount, oc: field, sealed }),
  z.strictObject({ kind: z.literal("LEND"), asset, amountAtoms: amount }),
  /** Null: all that is lent. */
  z.strictObject({ kind: z.literal("WITHDRAW"), asset, amountAtoms: amount.nullable() }),
]);
export const privateAddressCallPrepareSchema = z.strictObject({ publicKey: account, call: privateAddressCallSchema });
export const privateAddressCallPreparedSchema = z.object({ entry: z.string(), latestLedger: z.number().int().positive(), relayer: account });
export const privateAddressCallSubmitSchema = z.strictObject({ publicKey: account, call: privateAddressCallSchema, entry: z.string().min(1).max(8000) });
export const privateAddressCloseSchema = privateAddressRequestSchema;

/** Puts "Sent you a private payment" in the direct chat, with no amount and no transaction. */
export const privateNoticeRequestSchema = z.strictObject({ personId: uuidSchema });

const session = { auth: "session" } as const;
/** `replay: "none"`: nothing about the request is stored against the person; the service answers a repeat itself. */
const unlinked = { ...session, method: "POST", replay: "none" } as const;
const ok = z.object({ ok: z.literal(true) });

export const privateRoutes = {
  privateConfig: { ...session, method: "GET", path: "/v1/private/config", summary: "The private pool, its limits and who can see what", response: privateConfigSchema },
  privateNotes: {
    ...session, method: "GET", path: "/v1/private/notes", summary: "The pool's notes by position, the same for every caller",
    query: z.strictObject({ from: z.coerce.number().int().min(0).max(2 ** PRIVATE_DEPTH).optional() }), response: privateNotesSchema,
  },
  myPrivateReceivingKey: { ...session, method: "GET", path: "/v1/private/receiving-key", summary: "The actor's own receiving key", response: myPrivateReceivingKeySchema },
  putPrivateReceivingKey: { ...session, method: "POST", path: "/v1/private/receiving-key", summary: "Set the actor's receiving key under their account's signature", body: putPrivateReceivingKeySchema, response: privateReceivingKeySchema },
  contactPrivateReceivingKey: {
    ...session, method: "GET", path: "/v1/private/contacts/:userId/receiving-key", summary: "A contact's receiving key and its signature",
    notFound: "RESOURCE_NOT_FOUND", params: z.strictObject({ userId: z.string().min(1).max(64) }), response: privateReceivingKeySchema,
  },
  privatePayIn: { ...unlinked, path: "/v1/private/pay-in", summary: "Prepare a payment from the actor's account into the pool", body: privatePayInRequestSchema, response: privatePayInSchema },
  submitPrivatePayIn: { ...session, method: "POST", path: "/v1/private/pay-in/signature", summary: "The passkey signature of a prepared payment into the pool", body: submitPrivatePayInSchema, response: privatePayInResultSchema },
  privateRelay: { ...unlinked, path: "/v1/private/relay", summary: "Send a private spend or an open exit through the relayer", body: privateRelayRequestSchema, response: privateSendSchema },
  privateSwapQuote: { ...unlinked, path: "/v1/private/swap/quote", summary: "A short quote from the test trader at the fixed test price", body: privateSwapQuoteRequestSchema, response: privateSwapQuoteSchema },
  privateSwap: { ...unlinked, path: "/v1/private/swap", summary: "Send the asker's half of a quoted swap; both halves land together or not at all", body: privateSwapRequestSchema, response: privateSendSchema },
  privateAddressPrepare: { ...unlinked, path: "/v1/private/address/prepare", summary: "The transaction that would create a one-time address", body: privateAddressRequestSchema, response: privateAddressPreparedSchema },
  privateAddress: { ...unlinked, path: "/v1/private/address", summary: "Create a one-time address, its reserve paid by the relayer", body: privateAddressSubmitSchema, response: privateSendSchema },
  privateAddressCallPrepare: { ...unlinked, path: "/v1/private/address/call/prepare", summary: "The authorization a listed call of a one-time address needs", body: privateAddressCallPrepareSchema, response: privateAddressCallPreparedSchema },
  privateAddressCall: { ...unlinked, path: "/v1/private/address/call", summary: "Send a one-time address's signed call through the relayer", body: privateAddressCallSubmitSchema, response: privateSendSchema },
  privateAddressClosePrepare: { ...unlinked, path: "/v1/private/address/close/prepare", summary: "The transaction that would close an empty one-time address", body: privateAddressCloseSchema, response: privateAddressPreparedSchema },
  privateAddressClose: { ...unlinked, path: "/v1/private/address/close", summary: "Close an empty one-time address; its reserve goes back to the relayer", body: privateAddressSubmitSchema, response: privateSendSchema },
  privateNotice: { ...unlinked, path: "/v1/private/notice", summary: "Tell a contact in chat that a private payment was sent", body: privateNoticeRequestSchema, response: ok },
} as const;

export type PrivateSide = z.infer<typeof privateSideSchema>;
export type PrivateSpend = z.infer<typeof privateSpendSchema>;
export type PrivateOpenExit = z.infer<typeof privateOpenExitSchema>;
export type PrivateRelayRequest = z.infer<typeof privateRelayRequestSchema>;
export type PrivateSend = z.infer<typeof privateSendSchema>;
export type PrivateSendState = (typeof PRIVATE_SEND_STATES)[number];
export type PrivateConfig = z.infer<typeof privateConfigSchema>;
export type PrivateNotes = z.infer<typeof privateNotesSchema>;
export type PutPrivateReceivingKey = z.infer<typeof putPrivateReceivingKeySchema>;
export type PrivateReceivingKey = z.infer<typeof privateReceivingKeySchema>;
export type PrivateKeyProof = z.infer<typeof privateKeyProofSchema>;
export type PrivatePayInRequest = z.infer<typeof privatePayInRequestSchema>;
export type PrivatePayIn = z.infer<typeof privatePayInSchema>;
export type SubmitPrivatePayIn = z.infer<typeof submitPrivatePayInSchema>;
export type PrivatePayInResult = z.infer<typeof privatePayInResultSchema>;
export type PrivateSwapQuoteRequest = z.infer<typeof privateSwapQuoteRequestSchema>;
export type PrivateSwapQuote = z.infer<typeof privateSwapQuoteSchema>;
export type PrivateSwapRequest = z.infer<typeof privateSwapRequestSchema>;
export type PrivateAddressRequest = z.infer<typeof privateAddressRequestSchema>;
export type PrivateAddressPrepared = z.infer<typeof privateAddressPreparedSchema>;
export type PrivateAddressSubmit = z.infer<typeof privateAddressSubmitSchema>;
export type PrivateAddressCall = z.infer<typeof privateAddressCallSchema>;
export type PrivateAddressCallPrepare = z.infer<typeof privateAddressCallPrepareSchema>;
export type PrivateAddressCallPrepared = z.infer<typeof privateAddressCallPreparedSchema>;
export type PrivateAddressCallSubmit = z.infer<typeof privateAddressCallSubmitSchema>;
export type PrivateAddressCloseRequest = z.infer<typeof privateAddressCloseSchema>;
export type PrivateAddressCloseSubmit = PrivateAddressSubmit;
