/**
 * The HTTP shapes of businesses, invoices and checkout, and the signed invoice descriptor. Browser-safe: zod only.
 * This is their one definition; the server, its route table and the screens all read it.
 *
 * A checkout token is a bearer secret. It travels in request bodies only, never in a path or query, so that no access
 * log holds it; the screens keep it in the fragment of their page address (after `#`), which is never sent to a server.
 *
 * Nothing here is to be signed on the server's word: the digest to sign comes with the descriptor it is the hash of
 * (`encodeDescriptor`, with `termsText` and `referenceText`), and a guest's transaction is checked against them.
 *
 * Money is a canonical decimal string of atoms. Times are ISO 8601 UTC. A business, invoice, link or payment that is not
 * the actor's, is revoked or does not exist answers RESOURCE_NOT_FOUND.
 */
import { z } from "zod";
import { arrivalOfferSchema } from "./arrivals.ts";

export const ROLES = ["OWNER", "BILLING", "VIEWER", "WALLET"] as const;
export type Role = (typeof ROLES)[number];
/** OWNER manages roles. BILLING drafts, issues, voids and makes links. VIEWER reads. WALLET sets the receiving address and deals with money. */

export const INVOICE_STATUSES = ["DRAFT", "ISSUED", "PAYMENT_PENDING", "PAID", "EXPIRED", "VOID"] as const;
/** Why a confirmed payment did not pay the invoice. */
export const EXCEPTIONS = ["UNDER", "OVER", "WRONG_ASSET", "WRONG_RECIPIENT", "LATE", "DUPLICATE", "AFTER_VOID", "UNBOUND"] as const;
export type PaymentException = (typeof EXCEPTIONS)[number];
/** ACCEPT counts an exact payment to the right address as paying. REFUND is proven on the ledger. KEEP acknowledges it and changes nothing. */
/** A member's payment that nothing was handed out to sign for keeps the invoice this long. A signed one keeps it until it cannot land. */
export const HOLD_SECONDS = 120;
export const RESOLUTIONS = ["ACCEPT", "REFUND", "KEEP"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export const INVOICE_ERRORS = [
  "RESOURCE_NOT_FOUND", "REQUEST_INVALID", "IDEMPOTENCY_KEY_INVALID", "IDEMPOTENCY_CONFLICT", "INVOICES_DISABLED", "CHECKOUT_DISABLED",
  "ROLE_REQUIRED", "CANNOT_GRANT", "LAST_OWNER", "BUSINESS_LIMIT", "INVOICE_LIMIT", "LINK_LIMIT", "ASSET_UNKNOWN", "ZERO_AMOUNT",
  "AMOUNT_NOT_CANONICAL", "RECIPIENT_NOT_ACTIVATED", "INVOICE_STATE", "INVOICE_CHANGED", "ISSUE_PROOF_REFUSED", "INVOICE_TAMPERED",
  "INVOICE_NOT_PAYABLE", "INVOICE_PAYING", "HOLD_LIMIT", "INVOICE_ADDRESS_CHANGED", "PAYMENT_NOT_FOUND", "PAYMENT_NOT_FOR_INVOICE",
  "PAYMENT_CONFLICT", "RESOLUTION_REFUSED", "REFUND_NOT_PROVEN", "GUEST_TRANSACTION_CHANGED", "PAYMENT_NOT_POSSIBLE", "EXPORT_TOO_LARGE", "READ_UNAVAILABLE", "CAPABILITY_UNAVAILABLE",
] as const;
export type InvoiceErrorCode = (typeof INVOICE_ERRORS)[number];

const id = z.uuid();
const time = z.iso.datetime();
const atoms = z.string().regex(/^(0|[1-9][0-9]{0,38})$/);
const assetId = z.string().min(1).max(300);
const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const address = z.string().regex(/^[GC][A-Z2-7]{55}$/);
/** No control characters, lone surrogates or marks that override the direction of text. */
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]*$/u);
const role = z.enum(ROLES);
export const receivingSchema = z.strictObject({ kind: z.enum(["CLASSIC_G", "CONTRACT_C"]), address, bindingVersion: z.number().int().nonnegative() });

// ---- The signed descriptor ----

export const DESCRIPTOR_DOMAIN = "sync-stellar/invoice/1";
export const descriptorSchema = z.strictObject({
  version: z.literal(1), invoiceId: id, revision: z.number().int().positive(), businessId: id, businessName: line(80),
  number: z.number().int().positive(), networkId: hex32, recipient: receivingSchema, assetId, amountAtoms: atoms,
  issuedAt: time, expiresAt: time,
  /** Random, so that the hash and the reference say nothing about the business or the invoice. */
  salt: hex32,
  /** sha256 of the salt, title and details. */
  termsHash: hex32,
});
export type InvoiceDescriptor = z.infer<typeof descriptorSchema>;

const sorted = (value: unknown): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)]))
    : value;
/** The one encoding. Its sha256, in hex, is the descriptor hash that the issuer's passkey signs. */
export const encodeDescriptor = (d: InvoiceDescriptor): string => `${DESCRIPTOR_DOMAIN}\n${JSON.stringify(sorted(descriptorSchema.parse(d)))}`;

/** A WebAuthn assertion whose challenge is the 32 bytes of the descriptor hash. Base64url fields. */
export const issueAssertionSchema = z.strictObject({
  credentialId: z.string().min(1).max(1400).regex(/^[A-Za-z0-9_-]+$/),
  authenticatorData: z.string().min(1).max(4096).regex(/^[A-Za-z0-9_-]+$/),
  clientDataJSON: z.string().min(1).max(4096).regex(/^[A-Za-z0-9_-]+$/),
  signature: z.string().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/),
});
export type IssueAssertion = z.infer<typeof issueAssertionSchema>;

/** `descriptor.termsHash` is the sha256, in hex, of this. */
export const termsText = (salt: string, title: string, details: string | null): string =>
  `sync-stellar/invoice-terms/1\n${JSON.stringify([salt, title, details])}`;
/** The invoice's reference, and a payment's memo hash, is the sha256 of this. */
export const referenceText = (descriptorHash: string): string => `sync-stellar/invoice-reference/1\n${descriptorHash}`;

// ---- Checking the issuer's signature ----

/**
 * What a payer's browser needs to check the issuer's passkey signature over the descriptor, with `verifyIssue`.
 *
 * `tie: "SERVER_ASSERTED"`: nothing here lets the browser connect `publicKey` to the business without trusting the
 * server. A passing check shows that the holder of this key approved exactly these terms, so an answer whose terms were
 * altered without the key is caught. A server that replaces the key and the signature together is NOT caught. A payer
 * who must rule that out compares `keyFingerprint` with one the business gave them some other way. Screens say no more
 * than this.
 */
export const issueProofSchema = z.object({
  /** The passkey's P-256 public key, 65 bytes uncompressed. Base64url, as are the other three. */
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{87}$/),
  authenticatorData: z.string().regex(/^[A-Za-z0-9_-]{50,4096}$/),
  clientDataJSON: z.string().regex(/^[A-Za-z0-9_-]{1,4096}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/),
  tie: z.literal("SERVER_ASSERTED"),
});
export type IssueProof = z.infer<typeof issueProofSchema>;

const bytesOf = (b64url: string) => Uint8Array.from(atob(b64url.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const b64urlOf = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const digestOf = async (bytes: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const utf8 = (text: string) => new TextEncoder().encode(text);

/** A DER ECDSA signature as the 64 bytes WebCrypto reads. Throws on anything else. */
function rawSignature(der: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(64);
  let at = 2;
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw new Error("signature");
  for (const end of [32, 64]) {
    const length = der[at + 1];
    if (der[at] !== 0x02 || !length || at + 2 + length > der.length) throw new Error("signature");
    let n = der.subarray(at + 2, at + 2 + length);
    while (n.length > 32 && n[0] === 0) n = n.subarray(1);
    if (n.length > 32) throw new Error("signature");
    out.set(n, end - n.length);
    at += 2 + length;
  }
  if (at !== der.length) throw new Error("signature");
  return out;
}

/** sha256 of the public key, in hex. */
export const keyFingerprint = async (publicKey: string): Promise<string> =>
  [...await digestOf(bytesOf(publicKey))].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * True only if `proof` is a user-verified passkey assertion, made on this site, over the sha256 of exactly this
 * descriptor's encoding. `site` comes from the page itself (`location.hostname`, `location.origin`), never from the
 * server. See `issueProofSchema` for what this does not show.
 */
export async function verifyIssue(descriptor: InvoiceDescriptor, proof: IssueProof, site: { rpId: string; origin: string }): Promise<boolean> {
  try {
    const challenge = b64urlOf(await digestOf(utf8(encodeDescriptor(descriptor))));
    const client = bytesOf(proof.clientDataJSON);
    const said = JSON.parse(new TextDecoder().decode(client)) as { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
    if (said.type !== "webauthn.get" || said.challenge !== challenge || said.origin !== site.origin || said.crossOrigin === true) return false;
    const auth = bytesOf(proof.authenticatorData);
    if (auth.length < 37 || (auth[32]! & 0x05) !== 0x05 || b64urlOf(auth.subarray(0, 32)) !== b64urlOf(await digestOf(utf8(site.rpId)))) return false;
    const signed = new Uint8Array(auth.length + 32);
    signed.set(auth);
    signed.set(await digestOf(client), auth.length);
    const key = await crypto.subtle.importKey("raw", bytesOf(proof.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, rawSignature(bytesOf(proof.signature)), signed);
  } catch {
    return false;
  }
}

// ---- Requests ----

export const newBusinessBodySchema = z.strictObject({ name: line(80) });
/** The whole set of roles of one member. Empty removes them. */
export const setRolesBodySchema = z.strictObject({ personId: id, roles: z.array(role).max(ROLES.length) });
export const newInvoiceBodySchema = z.strictObject({
  title: line(120), details: z.string().max(2000).regex(/^[^\p{Cs}\u202a-\u202e\u2066-\u2069]*$/u).nullable().optional(),
  assetId, amountAtoms: atoms, expiresInSeconds: z.number().int().min(3600).max(7_776_000).optional(),
});
export const issueBodySchema = z.strictObject({ digest: hex32, assertion: issueAssertionSchema });
export const attachBodySchema = z.strictObject({ txHash: hex32, opIndex: z.number().int().min(0).max(99).optional() });
export const resolveBodySchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("ACCEPT"), note: line(280).optional() }),
  z.strictObject({ action: z.literal("KEEP"), note: line(280).optional() }),
  z.strictObject({ action: z.literal("REFUND"), refundTxHash: hex32, note: line(280).optional() }),
]);
export const pageQuery = z.strictObject({ before: id.optional(), limit: z.coerce.number().int().min(1).max(100).optional() });
const checkoutToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const checkoutBodySchema = z.strictObject({ checkoutToken });
/** As `payPaymentRequestBodySchema`: only what the payer chooses. The invoice fixes the rest. */
export const payInvoiceBodySchema = z.strictObject({
  checkoutToken,
  source: z.discriminatedUnion("type", [z.strictObject({ type: z.literal("ACCOUNT") }), z.strictObject({ type: z.literal("WALLET"), walletId: id })]),
  feeMode: z.enum(["XLM", "USDC"]),
  maxFeeAtoms: atoms,
});
/** `attemptKey` is 32 random bytes made by the payer's browser and kept there; it is what shows them their own payment again. */
const attemptKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const guestPayBodySchema = z.strictObject({ checkoutToken, from: z.string().regex(/^G[A-Z2-7]{55}$/), attemptKey });
export const guestStatusBodySchema = z.strictObject({ checkoutToken, attemptKey });
/** `signedXdr` is what the guest's wallet returned: the prepared transaction with its signature, changed in nothing. */
export const guestSubmitBodySchema = z.strictObject({ checkoutToken, attemptKey, signedXdr: z.string().min(1).max(16_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) });

// ---- Responses ----

export const businessSchema = z.object({
  id, name: z.string(), roles: z.array(role), createdAt: time, receiving: receivingSchema.nullable(),
  /** Nobody has checked who is behind a business. Screens say so. */
  verified: z.literal(false),
  /** Empty unless the actor is an owner. */
  members: z.array(z.object({ userId: id, roles: z.array(role) })),
});
export const businessListSchema = z.object({ businesses: z.array(businessSchema) });
export const auditListSchema = z.object({
  entries: z.array(z.object({ action: z.string(), actorId: id, subjectId: z.string().nullable(), detail: z.record(z.string(), z.string()), at: time })),
});

export const invoicePaymentSchema = z.object({
  id, assetId, amountAtoms: atoms, fromAddress: z.string(), toAddress: z.string(), txHash: hex32.nullable(), ledger: z.number().int(),
  paidAt: time,
  /** This is the payment that made the invoice paid. */
  settles: z.boolean(),
  exception: z.enum(EXCEPTIONS).nullable(),
  resolution: z.enum(["ACCEPTED", "REFUNDED", "KEPT"]).nullable(), /** Where a refund goes: the sender, or for a payment from another chain the address its payer named. */
  refundTo: z.string(), refundTxHash: hex32.nullable(), note: z.string().nullable(),
});
export const invoiceSchema = z.object({
  id, businessId: id, number: z.number().int(), revision: z.number().int(), replaces: id.nullable(), title: z.string(), details: z.string().nullable(),
  /** The lifetime asked for, from the moment of issue: a draft has no dates, and the issuer checks what they sign. */
  expiresInSeconds: z.number().int().positive(),
  assetId, amountAtoms: atoms, createdAt: time, issuedAt: time.nullable(), expiresAt: time.nullable(), status: z.enum(INVOICE_STATUSES),
  descriptor: descriptorSchema.nullable(), descriptorHash: hex32.nullable(), reference: hex32.nullable(),
  payments: z.array(invoicePaymentSchema),
  /** Payments that did not pay it and that nobody has dealt with. */
  openExceptions: z.number().int().nonnegative(),
  links: z.array(z.object({ id, createdAt: time, revoked: z.boolean() })),
  /** Until when money burned on another chain could still reach the business, whatever becomes of the invoice. */
  bridgeLateUntil: time.nullable(),
  /** For a voided invoice: money already on its way from another chain may still arrive. */
  notice: z.string().nullable(),
});
export const invoiceListSchema = z.object({ invoices: z.array(invoiceSchema) });
export const signingPayloadSchema = z.object({ descriptor: descriptorSchema, digest: hex32 });
/** The token is shown once; only its hash is kept. The page address is the screens' to build. */
export const newLinkSchema = z.object({ linkId: id, token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

/** What a payer is told, and no more. */
export const checkoutSchema = z.object({
  businessName: z.string(), verified: z.literal(false), number: z.number().int(), title: z.string(), details: z.string().nullable(),
  networkId: hex32, assetId, amountAtoms: atoms, recipient: receivingSchema, expiresAt: time,
  status: z.enum(["ISSUED", "PAYMENT_PENDING", "PAID", "EXPIRED", "VOID"]),
  /** Null unless a transfer from another chain can be quoted for it now. A guest needs `guestCheckout` too. */
  arrivals: arrivalOfferSchema.nullable(),
  descriptor: descriptorSchema, descriptorHash: hex32,
  /**
   * A payment made outside Sync to an ordinary (G) address carries this as its memo hash, and is found by it. A token
   * transfer to a contract (C) address cannot carry a memo: it is matched by its transaction hash, which the service
   * knows only for transactions it prepared.
   */
  reference: hex32,
  issue: issueProofSchema,
  /** The payment that paid it, from the ledger. Null unless `status` is PAID. `exception` is set where the business accepted it. */
  receipt: z.object({
    assetId, amountAtoms: atoms, toAddress: z.string(), txHash: hex32.nullable(), ledger: z.number().int().positive(), paidAt: time,
    exception: z.enum(EXCEPTIONS).nullable(),
  }).nullable(),
  guestCheckout: z.boolean(),
  /**
   * Set while PAYMENT_PENDING: when the hold ends at the earliest. It lasts longer while a payment that was signed may
   * still land. Who holds it is not said.
   */
  heldUntil: time.nullable(),
});
/**
 * The text whose sha256, in hex, is the ID of a member's payment of an invoice. The member's signature carries that ID,
 * so it says which signed invoice the approval pays; nothing the server records afterwards can move it to another.
 */
export const paymentIdText = (descriptorHash: string, attempt: number): string => `sync-stellar/invoice-payment/1\n${descriptorHash}\n${attempt}`;
/** As the browser computes it, from the descriptor it shows. It refuses to sign an entry that carries any other ID. */
export const invoicePaymentId = async (descriptorHash: string, attempt: number): Promise<string> =>
  [...await digestOf(utf8(paymentIdText(descriptorHash, attempt)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The intent to approve and send through the payment routes, and which invoice it pays. */
export const payInvoiceResponseSchema = z.object({ intentId: hex32, invoiceId: id, number: z.number().int(), reference: hex32, attempt: z.number().int().positive() })
  .describe([
    "Before signing, compute intentId yourself and refuse if the entry to be signed carries another ID.",
    'intentId = lowercase hex sha256 of the UTF-8 text "sync-stellar/invoice-payment/1\\n" + descriptorHash + "\\n" + attempt,',
    "where descriptorHash is the sha256 of encodeDescriptor(descriptor) of the invoice you show (recomputed, not taken",
    "from a field) and attempt is this answer's, in decimal with no padding.",
    'Example: descriptorHash "50d858e0985ecc7f60418aaf0cc5ab587f42c2570a884095a9e8ccacd0f6545c", attempt 2,',
    'intentId "5f527c43d70d33ff9c2db22b3cecffc3d7b7b14e240c6dbdfd6ef8aa85fdcc0a".',
  ].join(" "));
/**
 * An unsigned transaction for the guest's own wallet to sign and send. It can land until `validUntil` and not after,
 * two minutes at most, and holds the invoice until the ledger shows what became of it. After two that came to nothing,
 * the same caller of the same link waits ten minutes (HOLD_LIMIT).
 * Before signing, the screen decodes `xdr` and refuses unless: its hash is `txHash`; its source is the guest's address;
 * it has one operation, moving exactly the descriptor's asset and amount from that address to the descriptor's recipient;
 * and its upper time bound is `validUntil`. To a G address it is a payment with memo hash = reference. To a C address it
 * is the token contract's `transfer`, with no memo (a contract call cannot carry one): that one is matched by its
 * transaction hash. The signed transaction goes back through `guestSubmitCheckout`, which sends it.
 */
export const guestPaymentSchema = z.object({ xdr: z.string(), txHash: hex32, validUntil: time });
export const guestStatusSchema = z.object({
  status: z.enum(["AWAITING_PAYMENT", "CONFIRMED", "FAILED", "EXPIRED"]), txHash: hex32,
  /** The service was handed the signed transaction. It may have reached the ledger: nothing else is to be signed. */
  sent: z.boolean(),
  /** Only from a verified result on the ledger. `settles` false means it was recorded but did not pay the invoice. */
  receipt: invoicePaymentSchema.pick({ assetId: true, amountAtoms: true, fromAddress: true, toAddress: true, txHash: true, ledger: true, paidAt: true, settles: true, exception: true }).nullable(),
});

export type NewInvoiceBody = z.infer<typeof newInvoiceBodySchema>;
export type BusinessDto = z.infer<typeof businessSchema>;
export type InvoiceDto = z.infer<typeof invoiceSchema>;
export type InvoicePaymentDto = z.infer<typeof invoicePaymentSchema>;
export type CheckoutDto = z.infer<typeof checkoutSchema>;
export type GuestPaymentDto = z.infer<typeof guestPaymentSchema>;
export type GuestStatusDto = z.infer<typeof guestStatusSchema>;
export type PayInvoiceBody = z.infer<typeof payInvoiceBodySchema>;

// ---- Routes ----

export interface InvoiceRoute<R extends z.ZodType = z.ZodType, B extends z.ZodType = z.ZodType> {
  readonly method: "GET" | "POST";
  readonly path: string;
  /** `none`: no session and no CSRF cookie; the checkout token is the only authority. Rate-limit by address. */
  readonly auth: "session" | "none";
  readonly body?: B;
  readonly query?: z.ZodType;
  readonly response: R;
  readonly idempotencyKey?: true;
  readonly file?: "text/csv";
}
const empty = z.strictObject({});
const ok = z.object({ ok: z.literal(true) });
type More = Partial<Omit<InvoiceRoute, "response" | "body">>;
const post = <B extends z.ZodType, R extends z.ZodType>(path: string, body: B, response: R, more: More = {}): InvoiceRoute<R, B> & { readonly body: B } => ({ method: "POST", path, auth: "session", body, response, ...more });
const get = <R extends z.ZodType>(path: string, response: R, more: More = {}): InvoiceRoute<R> => ({ method: "GET", path, auth: "session", response, ...more });

export const INVOICE_ROUTES = {
  createBusiness: post("/v1/businesses", newBusinessBodySchema, businessSchema, { idempotencyKey: true }),
  listBusinesses: get("/v1/businesses", businessListSchema),
  business: get("/v1/businesses/:id", businessSchema),
  setBusinessRoles: post("/v1/businesses/:id/roles", setRolesBodySchema, businessSchema),
  setBusinessReceiving: post("/v1/businesses/:id/receiving", empty, businessSchema),
  businessAudit: get("/v1/businesses/:id/audit", auditListSchema),
  createInvoice: post("/v1/businesses/:id/invoices", newInvoiceBodySchema, invoiceSchema, { idempotencyKey: true }),
  listInvoices: get("/v1/businesses/:id/invoices", invoiceListSchema, { query: pageQuery }),
  exportInvoices: get("/v1/businesses/:id/invoices/export", z.string(), { file: "text/csv" }),
  invoice: get("/v1/invoices/:id", invoiceSchema),
  refreshInvoice: post("/v1/invoices/:id/refresh", empty, invoiceSchema),
  invoiceSigningPayload: post("/v1/invoices/:id/signing-payload", empty, signingPayloadSchema),
  issueInvoice: post("/v1/invoices/:id/issue", issueBodySchema, invoiceSchema),
  voidInvoice: post("/v1/invoices/:id/void", empty, invoiceSchema),
  reviseInvoice: post("/v1/invoices/:id/revise", newInvoiceBodySchema, invoiceSchema),
  createInvoiceLink: post("/v1/invoices/:id/links", empty, newLinkSchema),
  releaseInvoiceHold: post("/v1/invoices/:id/release-hold", empty, invoiceSchema),
  revokeInvoiceLink: post("/v1/invoices/:id/links/:linkId/revoke", empty, ok),
  attachInvoicePayment: post("/v1/invoices/:id/attach", attachBodySchema, invoiceSchema),
  resolveInvoicePayment: post("/v1/invoices/:id/payments/:paymentId/resolve", resolveBodySchema, invoiceSchema),
  checkout: post("/v1/checkout", checkoutBodySchema, checkoutSchema, { auth: "none" }),
  payCheckout: post("/v1/checkout/pay", payInvoiceBodySchema, payInvoiceResponseSchema),
  guestPayCheckout: post("/v1/checkout/guest", guestPayBodySchema, guestPaymentSchema, { auth: "none" }),
  guestSubmitCheckout: post("/v1/checkout/guest/submit", guestSubmitBodySchema, guestStatusSchema, { auth: "none" }),
  guestCheckoutStatus: post("/v1/checkout/guest/status", guestStatusBodySchema, guestStatusSchema, { auth: "none" }),
} as const satisfies Record<string, InvoiceRoute>;
export type InvoiceRouteName = keyof typeof INVOICE_ROUTES;
/** What a route answers, read from the table. */
export type InvoiceResponse<N extends InvoiceRouteName> = z.infer<(typeof INVOICE_ROUTES)[N]["response"]>;
/** What a route takes. `never` for a GET. */
export type InvoiceBody<N extends InvoiceRouteName> = (typeof INVOICE_ROUTES)[N] extends InvoiceRoute<z.ZodType, infer B> ? z.infer<B> : never;
