/**
 * The payment intent and its one canonical encoding. An intent is immutable: its hash covers the network, payer,
 * recipient, asset, exact amount, purpose, route, fee quote, expiry and idempotency key, so any economic change is a
 * different intent and needs a new approval. The intent ID is the operation ID the router keeps a receipt under.
 */
import { createHash, createPublicKey } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { stableJson } from "@sync-stellar/chain-stellar";
import { Refusal, TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { contractIdFor } from "@sync-stellar/sponsor";
import { assetIdSchema, atomsSchema, hex32Schema, uuidSchema } from "@sync-stellar/schemas";
import { z } from "zod";
import { swapDetailSchema } from "./swap-terms.ts";

export const INTENT_DOMAIN = "sync-stellar/payment-intent/1";

const positive = atomsSchema.refine((s) => s !== "0", "must be positive");
const time = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const contract = z.string().refine((s) => StrKey.isValidContract(s), "not a contract address");

const accountShape = { kind: z.enum(["CLASSIC_G", "CONTRACT_C"]), address: z.string() };
const matches = (a: { kind: string; address: string }) =>
  a.kind === "CLASSIC_G" ? StrKey.isValidEd25519PublicKey(a.address) : StrKey.isValidContract(a.address);
const accountSchema = z.strictObject(accountShape).refine(matches, "address does not match its kind");
/** `bindingVersion` is the version of the receiving address the person was shown. A later change makes it stale. */
const recipientSchema = z.strictObject({ ...accountShape, bindingVersion: z.number().int().nonnegative() }).refine(matches, "address does not match its kind");

const common = {
  networkId: hex32Schema,
  /** Another network here means a cross-chain transfer, which has no route yet. */
  destinationNetworkId: z.string().regex(/^[A-Za-z0-9:_-]{1,80}$/),
  payer: accountSchema,
  recipient: recipientSchema,
  inputAssetId: assetIdSchema,
  /** Another asset here means a swap, which has no route yet. */
  outputAssetId: assetIdSchema,
  amountAtoms: positive,
  feeMode: z.enum(["XLM", "USDC", "SELF_XLM"]),
  /** The most the person agreed to pay in fees, in the fee asset. A quote above it is refused. */
  maxFeeAtoms: atomsSchema,
};

const depositSchema = z.strictObject({
  groupId: uuidSchema,
  minSharesAtoms: positive,
  depositKey: hex32Schema,
  mandateHash: hex32Schema,
  /** Unix seconds, as the vault takes it. */
  deadline: time,
  /** The vault's NavQuote as base64 XDR, passed through unread. */
  navQuote: z.string().min(1).max(4096).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});

/** Hex of the passkey's 65-byte public key followed by its credential ID, at most 256 bytes. */
const keyDataSchema = z.string().regex(/^04[0-9a-f]{130,510}$/).refine((s) => s.length % 2 === 0, "not whole bytes")
  // The factory takes any 65 bytes, and an account whose key is no point of the curve can never sign.
  .refine((s) => onCurve(Buffer.from(s.slice(0, 130), "hex")), "not a P-256 public key");

function onCurve(key: Buffer): boolean {
  try {
    createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: key.subarray(1, 33).toString("base64url"), y: key.subarray(33, 65).toString("base64url") } });
    return true;
  } catch {
    return false;
  }
}

/**
 * Where contracts/account-factory (`address_of`) will create the account of this passkey: deployer the factory, salt sha256(key_data). The server
 * derives it itself; an address it has not derived is never shown as a receiving address. Store the factory with it.
 */
export const predictedAccountAddress = (factory: string, keyData: string, passphrase: string = TESTNET_PASSPHRASE): string =>
  contractIdFor(passphrase, factory, createHash("sha256").update(Buffer.from(keyDataSchema.parse(keyData), "hex")).digest());

export const termsSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("PAYMENT"), ...common, reference: hex32Schema.nullable() }),
  /** The payer's account does not exist yet: the router has the factory create it and pays from it in one call. */
  z.strictObject({ kind: z.literal("CREATE_AND_PAY"), ...common, reference: hex32Schema.nullable(), factory: contract, keyData: keyDataSchema }),
  z.strictObject({ kind: z.literal("VAULT_DEPOSIT"), ...common, member: accountSchema, deposit: depositSchema }),
  /** A linked outside wallet pays; the member's account receives and deposits in the same call. */
  z.strictObject({ kind: z.literal("FUNDED_DEPOSIT"), ...common, member: accountSchema, deposit: depositSchema }),
  /** The member exchanges one asset for another in their own account: its own step and its own approval. */
  z.strictObject({ kind: z.literal("SWAP"), ...common, swap: swapDetailSchema }),
]);
/** Whatever an intent may ask for. */
export type IntentTerms = z.infer<typeof termsSchema>;
/** What a payment or a contribution asks for. */
export type Terms = Exclude<IntentTerms, { kind: "SWAP" }>;

export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);

const intentShape = z.strictObject({
  version: z.literal(1),
  intentId: hex32Schema,
  actorUserId: uuidSchema,
  idempotencyKey: idempotencyKeySchema,
  network: z.strictObject({ id: hex32Schema, epoch: z.string().regex(/^[A-Za-z0-9]{1,16}$/) }),
  terms: termsSchema,
  route: z.strictObject({ id: z.enum(["ROUTER_PAY", "ROUTER_CREATE_AND_PAY", "ROUTER_DEPOSIT", "ROUTER_FUNDED_DEPOSIT", "ASSET_SWAP"]), contract }),
  fee: z.strictObject({
    mode: z.enum(["XLM", "USDC"]), assetId: assetIdSchema, atoms: positive,
    recipient: z.string().refine((s) => StrKey.isValidEd25519PublicKey(s) || StrKey.isValidContract(s), "not an address"),
    quoteHash: hex32Schema,
  }),
  expiresAt: time,
  expiresLedger: z.number().int().positive().max(0xffff_ffff),
});
/** Its terms are typed as a payment's; a swap's are read through `swapTermsOf`, after {@link isSwap}. */
export type PaymentIntent = Omit<z.infer<typeof intentShape>, "terms"> & { terms: Terms };
export const intentSchema = intentShape as unknown as z.ZodType<PaymentIntent>;
export const isSwap = (intent: PaymentIntent): boolean => (intent.terms as IntentTerms).kind === "SWAP";

function parsed<T>(schema: z.ZodType<T>, value: unknown, code: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Refusal(code, { field: result.error.issues[0]?.path.join(".") ?? "" });
  return result.data;
}
export const parseTerms = (value: unknown): Terms => parsed(termsSchema, value, "INTENT_TERMS_INVALID") as Terms;
export const parseIntent = (value: unknown): PaymentIntent => parsed(intentSchema, value, "INTENT_INVALID");

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Domain, a newline, then JSON with every object's keys sorted. Every value was checked, so there is one form only. */
export const encodeIntent = (intent: PaymentIntent): string => `${INTENT_DOMAIN}\n${stableJson(parseIntent(intent))}`;
export const intentHash = (intent: PaymentIntent): string => sha256(encodeIntent(intent));
/** What is asked for, without ID, quote or expiry: two attempts at the same payment share it. */
export const termsHash = (terms: IntentTerms): string => sha256(`${INTENT_DOMAIN}/terms\n${stableJson(parseTerms(terms))}`);

/**
 * What would happen if it succeeded: who pays whom how much of what. Fee choice, price quotes and deadlines left out, so
 * that a retry of the same payment is recognised while an earlier signature for it is unsettled. Creating the account on
 * the way is the same payment: an earlier entry that does so stays good after the account exists.
 */
export function effectHash(terms: IntentTerms): string {
  const t = parseTerms(terms);
  return sha256(`${INTENT_DOMAIN}/effect\n${stableJson([
    t.kind === "CREATE_AND_PAY" ? "PAYMENT" : t.kind, t.payer.address, t.recipient.address, t.inputAssetId, t.outputAssetId, t.destinationNetworkId, t.amountAtoms,
    "reference" in t ? t.reference : null, "member" in t ? t.member.address : null,
  ])}`);
}

/** The authorization nonce of every signer of an intent: two live signatures for one intent cannot both land. */
export const authNonce = (intentId: string): bigint => BigInt(`0x${sha256(`sync-stellar/auth-nonce/1\n${intentId}`).slice(0, 16)}`) & 0x7fff_ffff_ffff_ffffn;

/** Refuses anything that is not byte for byte the encoding of what it says. */
export function decodeIntent(text: string): PaymentIntent {
  const bad = () => new Refusal("INTENT_NOT_CANONICAL");
  if (!text.startsWith(`${INTENT_DOMAIN}\n`)) throw bad();
  let value: unknown;
  try {
    value = JSON.parse(text.slice(INTENT_DOMAIN.length + 1));
  } catch {
    throw bad();
  }
  const intent = parseIntent(value);
  if (encodeIntent(intent) !== text) throw bad();
  return intent;
}
