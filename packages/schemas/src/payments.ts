/** The payment API: what a client asks for, what it signs and what it is told. Amounts are strings of atoms. */
import { z } from "zod";
import { atomsSchema, base64UrlSchema, hex32Schema, timestampSchema, uuidSchema } from "./common.ts";

const classic = z.string().regex(/^G[A-Z2-7]{55}$/);
const contract = z.string().regex(/^C[A-Z2-7]{55}$/);
const address = z.string().regex(/^[GC][A-Z2-7]{55}$/);
const positive = atomsSchema.refine((s) => s !== "0", "must be positive");
const base64 = z.string().min(1).max(16_384).regex(/^[A-Za-z0-9+/]+={0,2}$/);

export const PAYMENT_ASSETS = ["XLM", "USDC"] as const;
const assetSchema = z.enum(PAYMENT_ASSETS);
/**
 * What a member may hold, receive and send from their own wallet. Payments through the app's router, requests, invoices
 * and swaps move PAYMENT_ASSETS only: the router takes no other token.
 */
export const WALLET_ASSETS = ["XLM", "USDC", "EURC"] as const;
const walletAssetSchema = z.enum(WALLET_ASSETS);
export const PAYMENT_STATES = [
  "DRAFT", "QUOTED", "AWAITING_SIGNATURE", "SIGNED", "SUBMITTED", "CONFIRMED", "FAILED", "EXPIRED", "CANCELLED", "UNKNOWN",
] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];
/** What the client may do next. */
export const PAYMENT_ACTIONS = ["QUOTE", "SIGN", "SUBMIT", "CANCEL"] as const;

/** ACCOUNT: the member's own smart account, created by this payment if it does not exist yet. WALLET: a linked wallet. */
export const paymentSourceSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ACCOUNT") }),
  z.strictObject({ type: z.literal("WALLET"), walletId: uuidSchema }),
]);
/**
 * Who is paid, chosen by the member and covered by their signature. PERSON: a contact, paid at their verified account.
 * ADDRESS: any G account or deployed contract.
 */
export const paymentPayeeSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("PERSON"), personId: uuidSchema }),
  z.strictObject({ type: z.literal("ADDRESS"), address }),
]);

const common = {
  source: paymentSourceSchema,
  amountAtoms: positive,
  /** The network fee is paid in this asset, on top of the amount. */
  feeMode: z.enum(["XLM", "USDC"]),
  /** The most the member agrees to pay in fees, in the fee asset. A higher quote is refused. */
  maxFeeAtoms: atomsSchema,
};
export const createPaymentRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("PAYMENT"), ...common, payee: paymentPayeeSchema, asset: assetSchema, reference: hex32Schema.optional() }),
  /** A contribution to the group's vault. From a wallet, the shares are still the member's. */
  z.strictObject({ kind: z.literal("GROUP_DEPOSIT"), ...common, groupId: uuidSchema, asset: z.literal("USDC") }),
]);

export const paymentMoneySchema = z.object({ asset: assetSchema, atoms: atomsSchema });
export const paymentSchema = z.object({
  id: hex32Schema,
  kind: z.enum(["PAYMENT", "GROUP_DEPOSIT"]),
  /** This payment also creates the member's account. */
  activatesAccount: z.boolean(),
  state: z.enum(PAYMENT_STATES),
  /** A code saying why it ended or waits, or null. */
  reason: z.string().nullable(),
  source: z.object({ type: z.enum(["ACCOUNT", "WALLET"]), address }),
  payee: z.object({
    type: z.enum(["PERSON", "ADDRESS", "GROUP"]), address, personId: uuidSchema.nullable(), groupId: uuidSchema.nullable(),
    name: z.string().nullable(),
  }),
  asset: assetSchema,
  amountAtoms: atomsSchema,
  feeMode: z.enum(["XLM", "USDC"]),
  maxFeeAtoms: atomsSchema,
  /** Set once quoted. */
  fee: paymentMoneySchema.nullable(),
  expiresAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
  txHash: hex32Schema.nullable(),
  /** Nothing about it can change any more. An ended payment that is not closed may still turn out to have happened. */
  closed: z.boolean(),
  next: z.array(z.enum(PAYMENT_ACTIONS)),
});
export const paymentListSchema = z.object({ payments: z.array(paymentSchema) });

/** `credentialId`: which of the member's passkeys signs. Without it, their oldest working owner passkey. */
export const signingPayloadRequestSchema = z.strictObject({ credentialId: base64UrlSchema.optional() });
const passkeySignerSchema = z.object({
  type: z.literal("PASSKEY"), address: contract, contexts: z.number().int().positive(), credentialId: base64UrlSchema,
  /**
   * The authorization entry to approve (base64 XDR, unsigned). The browser computes the challenge itself from this, the
   * passphrase and `contextRuleIds`, checks that the entry says what is shown, and signs what it computed. The nonce and
   * the expiry ledger are in the entry.
   */
  unsignedEntry: base64,
  /** The account's rule for each context of the entry, in order. */
  contextRuleIds: z.array(z.number().int().nonnegative()).min(1),
  /** Set when the account does not exist yet: its address must be the one `factory` derives from `keyData`. */
  newAccount: z.object({ factory: contract, keyData: z.string().regex(/^04(?:[0-9a-f]{2}){65,}$/) }).nullable(),
  /** PublicKeyCredentialRequestOptions, JSON form, for navigator.credentials.get. Its challenge is only compared. */
  publicKey: z.record(z.string(), z.unknown()),
  expiresAt: timestampSchema,
}).refine((signer) => signer.contextRuleIds.length === signer.contexts, { path: ["contextRuleIds"], message: "one per context" });
export const paymentSignerSchema = z.discriminatedUnion("type", [
  passkeySignerSchema,
  /** The wallet signs this authorization entry (base64 XDR) and returns the whole signed entry. */
  z.object({
    type: z.literal("WALLET"), address: classic, contexts: z.number().int().positive(), unsignedEntry: base64,
    signatureExpirationLedger: z.number().int().positive(),
  }),
]);
const signedCommon = {
  intentId: hex32Schema, tokenContract: contract, amountAtoms: atomsSchema, feeTokenContract: contract, feeAtoms: atomsSchema,
  expiresLedger: z.string().regex(/^[0-9]+$/),
};
const signedDeposit = {
  ...signedCommon, member: contract, vault: contract, minSharesAtoms: atomsSchema, depositKey: hex32Schema, mandateHash: hex32Schema,
  deadline: z.string().regex(/^[0-9]+$/),
};
/** What the signature covers, read from the arguments that are signed. `action` is the router function. */
export const paymentSignedSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("pay"), payer: z.union([contract, classic]), recipient: z.union([contract, classic]), ...signedCommon }),
  /** The payer is the account that `keyData` creates. */
  z.strictObject({ action: z.literal("create_and_pay"), keyData: z.string().regex(/^[0-9a-f]+$/), recipient: z.union([contract, classic]), ...signedCommon }),
  z.strictObject({ action: z.literal("deposit"), ...signedDeposit }),
  z.strictObject({ action: z.literal("fund_and_deposit"), payer: z.union([contract, classic]), ...signedDeposit }),
]);
export const paymentSigningPayloadSchema = z.object({
  paymentId: hex32Schema,
  intentHash: hex32Schema,
  networkPassphrase: z.string(),
  expiresAt: timestampSchema,
  expiresLedger: z.number().int().positive(),
  /** The network's ledger as this was answered: with the one above, how long a signature would stay usable. */
  ledger: z.number().int().positive(),
  /** `signed` is what the signature covers. `notSigned` is shown apart and labelled as not covered. */
  shown: z.object({ signed: paymentSignedSchema, notSigned: z.record(z.string(), z.string()) }),
  signers: z.array(paymentSignerSchema),
});

export const authorisePaymentRequestSchema = z.strictObject({
  signatures: z.array(z.union([
    z.strictObject({
      address: contract,
      passkey: z.strictObject({
        credentialId: base64UrlSchema, clientDataJSON: base64UrlSchema, authenticatorData: base64UrlSchema, signature: base64UrlSchema,
      }),
    }),
    z.strictObject({ address: classic, signedEntry: base64 }),
  ])).min(1).max(2),
});

export const balanceSchema = z.object({ asset: walletAssetSchema, atoms: atomsSchema });
export const balancesSchema = z.object({
  networkId: hex32Schema,
  /** The member's smart account, or the address it will have. Balances are null when they could not be read. */
  account: z.object({ address: contract, deployed: z.boolean(), balances: z.array(balanceSchema).nullable() }).nullable(),
  wallets: z.array(z.object({ walletId: uuidSchema, address: classic, balances: z.array(balanceSchema).nullable() })),
});

/**
 * READY: the member's verified account. NOT_DEPLOYED: the address their account will have, checked against the factory;
 * the first payment from it creates the account. UNAVAILABLE: no address may be shown.
 */
export const receiveAddressSchema = z.object({
  status: z.enum(["READY", "NOT_DEPLOYED", "UNAVAILABLE"]),
  address: contract.nullable(),
  reason: z.string().nullable(),
  networkId: hex32Schema,
  assets: z.array(walletAssetSchema),
  /** An address this member was shown once that is not their account's. The same passkey controls what was sent there. */
  earlierAddress: contract.optional(),
});

export const activationQuoteSchema = z.object({
  /** ACTIVE: there is an account. GRANTED: a recorded grant pays. NEEDS_PAYER: only a first payment can pay. */
  status: z.enum(["ACTIVE", "GRANTED", "NEEDS_PAYER", "UNAVAILABLE"]),
  grant: z.object({ source: z.enum(["TESTNET_BUDGET", "GROUP_SPONSOR", "INVITER"]), maxFeeStroops: atomsSchema, expiresAt: timestampSchema }).nullable(),
  /** The member can instead pay from the address shown for receiving, which creates the account and pays the fee. */
  payWithFirstPayment: z.boolean(),
});
export const accountActivationSchema = z.object({
  status: z.enum(["PENDING", "ACTIVE", "FAILED", "UNKNOWN"]),
  address: contract.nullable(),
  txHash: hex32Schema.nullable(),
});

export type CreatePaymentRequest = z.infer<typeof createPaymentRequestSchema>;
export type PaymentDto = z.infer<typeof paymentSchema>;
export type PaymentList = z.infer<typeof paymentListSchema>;
export type SigningPayloadRequest = z.infer<typeof signingPayloadRequestSchema>;
export type PaymentSigningPayload = z.infer<typeof paymentSigningPayloadSchema>;
export type AuthorisePaymentRequest = z.infer<typeof authorisePaymentRequestSchema>;
export type Balances = z.infer<typeof balancesSchema>;
export type ReceiveAddress = z.infer<typeof receiveAddressSchema>;
export type ActivationQuote = z.infer<typeof activationQuoteSchema>;
export type ActivationResult = z.infer<typeof accountActivationSchema>;

/** Everything of the member's own that is not finished, by reference only: the details are read from the route of its kind. */
export const openIntentsQuerySchema = z.strictObject({ before: hex32Schema.optional(), limit: z.coerce.number().int().min(1).max(100).optional() });
export const openIntentSchema = z.object({
  /** PAYMENT and GROUP_DEPOSIT are read at /v1/payment-intents/:id, SWAP at /v1/asset-swaps/:id, WALLET_SEND at /v1/wallet-sends/:id, FUNDING_DEPOSIT at /v1/funding/:id. */
  kind: z.enum(["PAYMENT", "GROUP_DEPOSIT", "SWAP", "WALLET_SEND", "FUNDING_DEPOSIT"]),
  id: hex32Schema,
  state: z.string().max(40),
  flags: z.array(z.string().max(40)),
  groupId: uuidSchema.nullable(),
});
/** `next`: pass as `before` for the following page; null on the last one. Ordered by id, so nothing is skipped or repeated. */
export const openIntentListSchema = z.object({ intents: z.array(openIntentSchema), next: hex32Schema.nullable() });
export type OpenIntentList = z.infer<typeof openIntentListSchema>;

/**
 * A payment a linked wallet makes and pays for itself: one classic transaction, with no app fee and nothing of the app's
 * in between. The server builds it, the wallet signs exactly those bytes, and it is sent once.
 */
export const createWalletSendRequestSchema = z.strictObject({
  walletId: uuidSchema,
  payee: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("PERSON"), personId: uuidSchema }),
    z.strictObject({ type: z.literal("ADDRESS"), address }),
  ]),
  asset: walletAssetSchema,
  amountAtoms: positive,
  /** The member chose to open the destination account with this payment, having been told it does not exist. */
  createAccount: z.boolean().optional(),
});
export const submitWalletSendRequestSchema = z.strictObject({ signedXdr: base64 });
export const walletSendSchema = z.object({
  id: hex32Schema,
  state: z.enum(["BUILT", "SIGNED", "SUBMITTED", "CONFIRMED", "FAILED", "EXPIRED", "CANCELLED", "UNKNOWN"]),
  reason: z.string().nullable(),
  source: classic,
  destination: address,
  personId: uuidSchema.nullable(),
  asset: walletAssetSchema,
  amountAtoms: atomsSchema,
  /** PAYMENT or CREATE_ACCOUNT on the classic ledger, TRANSFER into a contract account. */
  operation: z.enum(["PAYMENT", "CREATE_ACCOUNT", "TRANSFER"]),
  /** The most the wallet can be charged by the network, and what it was charged once the ledger said. */
  maxFeeStroops: atomsSchema,
  chargedStroops: atomsSchema.nullable(),
  expiresAt: timestampSchema,
  txHash: hex32Schema,
  /** The transaction to sign, only while it is waiting to be signed. */
  unsignedXdr: z.string().nullable(),
  /** False once the ledger has shown that it can never move anything, or that it did. */
  mayStillLand: z.boolean(),
});
export const walletSpendableSchema = z.object({
  address: classic,
  /** What can be sent: the balance less the reserve the network holds and what open offers have promised. */
  xlmAtoms: atomsSchema,
  /** Null without a USDC trustline. */
  usdcAtoms: atomsSchema.nullable(),
  /** Null without a EURC trustline. */
  eurcAtoms: atomsSchema.nullable().optional(),
  reserveStroops: atomsSchema,
  /** The most a payment to a classic account can cost. A payment into a contract account states its own. */
  classicFeeStroops: atomsSchema,
});
export type CreateWalletSendRequest = z.infer<typeof createWalletSendRequestSchema>;
export type SubmitWalletSendRequest = z.infer<typeof submitWalletSendRequestSchema>;
export type WalletSendDto = z.infer<typeof walletSendSchema>;
export type WalletSpendable = z.infer<typeof walletSpendableSchema>;
