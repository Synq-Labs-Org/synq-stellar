/**
 * Businesses, invoices and checkout in the browser.
 *
 * Nothing here trusts the server's word about what will be signed: descriptors, digests, terms and references are
 * recomputed here from the shapes in `@sync-stellar/invoices/wire`; a guest's unsigned transaction is decoded and
 * compared with the signed descriptor before a wallet is asked for anything; a member's payment payload is handed to
 * the existing payment check. The checkout token lives only in the page's fragment and this module's memory: it is
 * never written to storage, a log, a page title or a URL that leaves the browser.
 */
import { z } from "zod";
import type { AuthorisePaymentRequest, PaymentDto, PaymentSigningPayload } from "@sync-stellar/schemas";
import {
  HOLD_SECONDS, INVOICE_ROUTES, descriptorSchema, encodeDescriptor, invoicePaymentId, referenceText, termsText, verifyIssue, type BusinessDto, type CheckoutDto,
  type GuestPaymentDto, type GuestStatusDto, type InvoiceDescriptor, type InvoiceDto, type InvoicePaymentDto,
  type InvoiceResponse, type InvoiceRouteName, type PaymentException, type Resolution,
} from "@sync-stellar/invoices/wire";
import { ApiFailure, limited, sessionLost } from "./api.ts";
import { grouped } from "./amount.ts";
import { currentLedger } from "./chain-read.ts";
import { TESTNET_NETWORK_ID, TESTNET_PASSPHRASE } from "./network.ts";
import { checkPayment, Mismatch, type Checked } from "./paymentCheck.ts";
import { ABSURD_SEQUENCE } from "./walletSend.ts";
import type { Asked } from "./asked.ts";
import type { AssetCode } from "./payments.ts";
import { assetOf } from "./requests.ts";
import type { Status } from "./status.ts";

// ---- Calls ----

export interface InvoiceCallOptions {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  /** Idempotency key: the same key asks about the same request again. */
  key?: string;
  signal?: AbortSignal;
}

const errorShape = z.object({ error: z.object({ code: z.string().min(1).max(80), requestId: z.string().nullable().optional(), field: z.string().nullable().optional() }) });

async function invoiceFailure(response: Response): Promise<ApiFailure> {
  const parsed = errorShape.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return new ApiFailure("UNREACHABLE", response.status);
  const { code, requestId, field } = parsed.data.error;
  return new ApiFailure(code, response.status, requestId ?? null, field ?? null);
}

/** The one way an invoice screen talks to the server. Responses and bodies are checked against the shared route table. */
export async function invoiceApi<N extends InvoiceRouteName>(
  name: N,
  options: InvoiceCallOptions = {},
): Promise<InvoiceResponse<N>> {
  const route = INVOICE_ROUTES[name];
  const path = route.path.replace(/:([A-Za-z]+)/g, (_all, key: string) => {
    const value = options.params?.[key];
    if (value === undefined || value === "") throw new Error(`INVOICE_CALL_PARAM: ${key}`);
    return encodeURIComponent(value);
  });
  const search = new URLSearchParams(options.query ?? {}).toString();
  const mutation = route.method !== "GET";
  const headers: Record<string, string> = { accept: route.file ?? "application/json" };
  if (mutation) {
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = options.key ?? crypto.randomUUID();
  }
  return limited(search ? `${path}?${search}` : path, {
    method: route.method,
    headers,
    credentials: "same-origin",
    ...(mutation ? { body: JSON.stringify(options.body ?? {}) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  }, async (response) => {
    if (!response.ok) {
      const failure = await invoiceFailure(response);
      // As for every other call: a session that ended takes the app back to signing in.
      if (route.auth === "session" && (failure.code === "SESSION_EXPIRED" || failure.code === "UNAUTHENTICATED")) sessionLost();
      throw failure;
    }
    const parsed = route.response.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ApiFailure("UNREACHABLE", response.status);
    return parsed.data as InvoiceResponse<N>;
  });
}

/** The invoices spreadsheet. Read by the app first so a refusal is shown in words and no file is saved. */
export async function exportInvoicesCsv(businessId: string, query: Record<string, string> = {}): Promise<Blob> {
  const route = INVOICE_ROUTES.exportInvoices;
  const path = route.path.replace(":id", encodeURIComponent(businessId));
  const search = new URLSearchParams(query).toString();
  return limited(search ? `${path}?${search}` : path, { credentials: "same-origin", headers: { accept: "text/csv" } }, async (response) => {
    if (!response.ok) throw await invoiceFailure(response);
    return response.blob();
  });
}

// ---- The checkout token: fragment only, read once, scrubbed ----

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const isCheckoutToken = (value: string): boolean => TOKEN.test(value);

let held: string | null = null;

/**
 * Reads a checkout token from the page's fragment and immediately replaces the address with `#/checkout`, so the token
 * leaves the address bar and the session history and the app stays on the checkout. A reload starts without it.
 * A newer link opened in the same tab replaces the held one. Nothing is written to storage.
 */
export function takeCheckoutToken(loc: Pick<Location, "hash" | "pathname" | "search"> = location,
  hist: Pick<History, "replaceState"> = history): string | null {
  // Whatever follows `checkout/` leaves the address bar, whether or not it is a whole token.
  const found = /^#\/?checkout\/(.+)$/.exec(loc.hash);
  if (!found) return held;
  const token = found[1]!.split(/[/?&]/)[0]!;
  held = TOKEN.test(token) ? token : null;
  hist.replaceState(null, "", `${loc.pathname}${loc.search}#/checkout`);
  return held;
}

/** Which link each payment was started from, so that it can be gone back to. In memory only, like the token itself. */
const started = new Map<string, string>();
export const startedFrom = (intentId: string, token: string): void => { started.set(intentId, token); };
export const knowsCheckoutOf = (intentId: string): boolean => started.has(intentId);
/** Holds that payment's link again, for the checkout page to read. */
export function holdCheckoutOf(intentId: string): void {
  held = started.get(intentId) ?? held;
}

export const hasCheckoutToken = (): boolean => held !== null;

/** For a new link in the same tab, and never kept anywhere else. */
export function forgetCheckoutToken(): void {
  held = null;
  started.clear();
}

/** Where a one-time checkout link points. The token is after `#`, so it is never sent to a server. */
export function checkoutUrl(token: string, origin = location.origin, pathname = location.pathname): string {
  return `${origin}${pathname}#/checkout/${token}`;
}

// ---- Hashes the browser recomputes itself ----

const encoder = new TextEncoder();

/** The bytes of a lowercase hex string: what a passkey challenge is made of. */
export function bytesFromHex(hex: string): Uint8Array<ArrayBuffer> {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) throw new Error("HEX_INVALID");
  return Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
}

export function hexOf(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(text: string): Promise<string> {
  return hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
}

export const descriptorDigest = (descriptor: InvoiceDescriptor): Promise<string> => sha256Hex(encodeDescriptor(descriptor));
export const termsDigest = (salt: string, title: string, details: string | null): Promise<string> => sha256Hex(termsText(salt, title, details));
export const referenceFor = (descriptorHash: string): Promise<string> => sha256Hex(referenceText(descriptorHash));

// ---- What an asset is called ----

export const assetCodeOf = (assetId: string): AssetCode | null => assetOf(assetId);
export const assetName = (assetId: string): string => assetCodeOf(assetId) ?? "an asset this page cannot check";
export function amountText(assetId: string, atoms: string): string {
  const code = assetCodeOf(assetId);
  return code ? `${grouped(atoms)} ${code}` : `${atoms} atoms (unknown asset)`;
}

// ---- Descriptor checks ----

export interface DescriptorCheck {
  problems: string[];
  digest: string | null;
}

const notTestnet = "This invoice is not for Stellar testnet.";

/** The site a passkey assertion must have been made on: read from this page, never from the server. */
const thisSite = () => ({ rpId: globalThis.location?.hostname ?? "", origin: globalThis.location?.origin ?? "" });

/**
 * Everything the payer sees about a checkout, recomputed from the signed descriptor and compared with the rest, and the
 * passkey signature over that descriptor. The signature shows that the holder of the key approved these terms; it does
 * not show that the key is the business's, which only the server says.
 */
export async function verifyCheckout(checkout: CheckoutDto): Promise<DescriptorCheck> {
  const parsed = descriptorSchema.safeParse(checkout.descriptor);
  if (!parsed.success) return { problems: ["The invoice's signed details cannot be read."], digest: null };
  const d = parsed.data;
  const problems: string[] = [];
  const digest = await descriptorDigest(d);
  if (digest !== checkout.descriptorHash) problems.push("The invoice's digest does not match its signed details.");
  if (await termsDigest(d.salt, checkout.title, checkout.details) !== d.termsHash) problems.push("The title or description differs from what was signed.");
  if (await referenceFor(digest) !== checkout.reference) problems.push("The payment reference does not match the invoice.");
  if (checkout.networkId !== TESTNET_NETWORK_ID || d.networkId !== TESTNET_NETWORK_ID) problems.push(notTestnet);
  if (checkout.businessName !== d.businessName) problems.push("The business name differs from what was signed.");
  if (checkout.number !== d.number) problems.push("The invoice number differs from what was signed.");
  if (checkout.assetId !== d.assetId) problems.push("The asset differs from what was signed.");
  if (checkout.amountAtoms !== d.amountAtoms) problems.push("The amount differs from what was signed.");
  if (checkout.expiresAt !== d.expiresAt) problems.push("The expiry differs from what was signed.");
  if (checkout.recipient.kind !== d.recipient.kind || checkout.recipient.address !== d.recipient.address
    || checkout.recipient.bindingVersion !== d.recipient.bindingVersion) problems.push("The receiving address differs from what was signed.");
  if (!checkout.issue || !(await verifyIssue(d, checkout.issue, thisSite()))) problems.push("The passkey signature over these terms does not check out.");
  return { problems, digest };
}

/** An issued invoice's own fields against the descriptor it carries. A draft has nothing signed yet. */
export async function verifyInvoice(invoice: InvoiceDto): Promise<DescriptorCheck> {
  if (invoice.descriptor === null) {
    return invoice.status === "DRAFT"
      ? { problems: [], digest: null }
      : { problems: ["This invoice has no signed details, so nothing about it can be checked."], digest: null };
  }
  const parsed = descriptorSchema.safeParse(invoice.descriptor);
  if (!parsed.success) return { problems: ["The invoice's signed details cannot be read."], digest: null };
  const d = parsed.data;
  const problems: string[] = [];
  const digest = await descriptorDigest(d);
  if (invoice.descriptorHash !== digest) problems.push("The invoice's digest does not match its signed details.");
  if (await termsDigest(d.salt, invoice.title, invoice.details) !== d.termsHash) problems.push("The title or description was changed after signing.");
  if (await referenceFor(digest) !== invoice.reference) problems.push("The payment reference does not match the signed details.");
  if (d.networkId !== TESTNET_NETWORK_ID) problems.push(notTestnet);
  if (d.invoiceId !== invoice.id) problems.push("The signed details are for another invoice.");
  if (d.businessId !== invoice.businessId) problems.push("The signed details are for another business.");
  if (d.number !== invoice.number) problems.push("The invoice number differs from what was signed.");
  if (d.revision !== invoice.revision) problems.push("The revision differs from what was signed.");
  if (d.assetId !== invoice.assetId) problems.push("The asset differs from what was signed.");
  if (d.amountAtoms !== invoice.amountAtoms) problems.push("The amount differs from what was signed.");
  if (d.expiresAt !== invoice.expiresAt) problems.push("The expiry differs from what was signed.");
  if (d.issuedAt !== invoice.issuedAt) problems.push("The issue time differs from what was signed.");
  return { problems, digest };
}

/** What the issuer is about to sign: its own digest, terms, reference, business and receiving address. */
export async function verifySigningPayload(payload: { descriptor: InvoiceDescriptor; digest: string },
  invoice: InvoiceDto, business: Pick<BusinessDto, "id" | "name" | "receiving">): Promise<DescriptorCheck> {
  const parsed = descriptorSchema.safeParse(payload.descriptor);
  if (!parsed.success) return { problems: ["The invoice's signed details cannot be read."], digest: null };
  const d = parsed.data;
  const problems: string[] = [];
  const digest = await descriptorDigest(d);
  if (digest !== payload.digest) problems.push("The digest to sign is not the hash of the invoice shown.");
  if (d.invoiceId !== invoice.id) problems.push("The signed details are for another invoice.");
  if (d.businessId !== business.id || d.businessId !== invoice.businessId) problems.push("The signed details are for another business.");
  if (d.businessName !== business.name) problems.push("The business name differs from this business.");
  if (d.number !== invoice.number || d.revision !== invoice.revision) problems.push("The invoice number or revision differs.");
  if (d.assetId !== invoice.assetId) problems.push("The asset differs from the invoice.");
  if (d.amountAtoms !== invoice.amountAtoms) problems.push("The amount differs from the invoice.");
  // A draft has no times of its own yet; issuing sets them from what is signed.
  if (invoice.expiresAt !== null && d.expiresAt !== invoice.expiresAt) problems.push("The expiry differs from the invoice.");
  if (invoice.expiresAt === null && Date.parse(d.expiresAt) - Date.parse(d.issuedAt) !== invoice.expiresInSeconds * 1000) {
    problems.push("The expiry differs from how long the draft was to stay open.");
  }
  if (invoice.issuedAt !== null && d.issuedAt !== invoice.issuedAt) problems.push("The issue time differs from the invoice.");
  if (await termsDigest(d.salt, invoice.title, invoice.details) !== d.termsHash) problems.push("The title or description does not match the terms hash.");
  if (invoice.descriptorHash !== null && invoice.descriptorHash !== digest) problems.push("The invoice already has another digest.");
  const reference = await referenceFor(digest);
  if (invoice.reference !== null && invoice.reference !== reference) problems.push("The invoice already has another payment reference.");
  if (d.networkId !== TESTNET_NETWORK_ID) problems.push(notTestnet);
  if (!business.receiving) problems.push("This business has no receiving address to be paid at.");
  else if (d.recipient.kind !== business.receiving.kind || d.recipient.address !== business.receiving.address || d.recipient.bindingVersion !== business.receiving.bindingVersion) {
    problems.push("The receiving address is not the one this business set.");
  }
  const life = (Date.parse(d.expiresAt) - Date.parse(d.issuedAt)) / 1000;
  if (!(life >= 3600 && life <= 7_776_000)) problems.push("It would stay open for less than an hour or more than 90 days.");
  return { problems, digest };
}

// ---- Receipts and states ----

/**
 * The payment that did pay this invoice: exact signed recipient, asset and amount, on the ledger, and the one that
 * settled it. A late or unbound exact payment the business explicitly accepted counts; any other exception does not.
 */
export function settlingPayment(invoice: InvoiceDto): InvoicePaymentDto | null {
  const d = invoice.descriptor;
  if (!d) return null;
  return invoice.payments.find((p) => p.settles
    && (p.exception === null || (p.resolution === "ACCEPTED" && (p.exception === "LATE" || p.exception === "UNBOUND")))
    && p.assetId === d.assetId && p.amountAtoms === d.amountAtoms && p.toAddress === d.recipient.address
    && p.txHash !== null && p.ledger > 0) ?? null;
}

export interface InvoiceVerdict {
  status: Status;
  label: string;
  detail: string;
  settled: InvoicePaymentDto | null;
}

/** What the business's invoice page may say. Paid needs a verified invoice and a matching verified payment. */
export function invoiceVerdict(invoice: InvoiceDto, check: DescriptorCheck): InvoiceVerdict {
  const settled = check.problems.length === 0 && check.digest !== null ? settlingPayment(invoice) : null;
  if (check.problems.length > 0) {
    return { status: "unknown", label: "Needs a look", detail: "These details do not match what was signed. Do not rely on the status until it is checked.", settled: null };
  }
  switch (invoice.status) {
    case "DRAFT":
      return { status: "pending", label: "Draft", detail: "Not issued yet. It cannot be paid until you approve it with your passkey.", settled: null };
    case "VOID":
      return { status: "failed", label: "Void", detail: "It cannot be paid. Money already sent is not cancelled; check the payments below.", settled: null };
    case "PAID":
      return settled
        ? { status: "confirmed", label: "Paid", detail: "A payment of the exact amount to the signed address is recorded with its transaction.", settled }
        : { status: "unknown", label: "Needs a look", detail: "The server says this invoice is paid, but no payment matching what was signed is recorded. Do not treat it as paid here.", settled: null };
    case "PAYMENT_PENDING":
      return { status: "unknown", label: "Still checking", detail: "A payment of this invoice is being checked. It is not paid until a matching receipt is recorded.", settled: null };
    case "ISSUED":
      return { status: "pending", label: "Awaiting payment", detail: "No verified payment yet. It is paid only when a matching receipt is recorded.", settled: null };
    case "EXPIRED":
      return { status: "failed", label: "Expired", detail: "Its time ran out and it cannot be paid.", settled: null };
  }
}

/** Everything a payment receipt must satisfy to count as paying a verified invoice. */
export function verifyPayment(payment: InvoicePaymentDto, invoice: InvoiceDto): string[] {
  const d = invoice.descriptor;
  if (!d) return ["The invoice has no signed details."];
  const problems: string[] = [];
  if (payment.assetId !== d.assetId) problems.push("It was paid in another asset than the signed one.");
  if (payment.amountAtoms !== d.amountAtoms) problems.push("It was paid for another amount than the signed one.");
  if (payment.toAddress !== d.recipient.address) problems.push("It went to another address than the signed recipient.");
  if (!payment.settles) problems.push("It is not the payment that settled the invoice.");
  if (payment.exception !== null && !(payment.resolution === "ACCEPTED" && (payment.exception === "LATE" || payment.exception === "UNBOUND"))) {
    problems.push(`It is recorded as ${EXCEPTION_LABEL[payment.exception]}, so it does not pay the invoice.`);
  }
  if (!payment.txHash || !/^[0-9a-f]{64}$/.test(payment.txHash)) problems.push("It has no transaction hash.");
  if (!(payment.ledger > 0)) problems.push("It has no ledger entry.");
  return problems;
}

export type CheckoutReceipt = NonNullable<CheckoutDto["receipt"]>;

/**
 * The receipt a paid link shows, only if it matches the signed terms: the exact amount of the asset at the signed
 * address, with a transaction, and no exception but one a business may accept as paying.
 */
export function checkoutReceipt(checkout: CheckoutDto): CheckoutReceipt | null {
  const d = checkout.descriptor;
  const r = checkout.receipt;
  return checkout.status === "PAID" && r && r.assetId === d.assetId && r.amountAtoms === d.amountAtoms && r.toAddress === d.recipient.address
    && r.txHash !== null && /^[0-9a-f]{64}$/.test(r.txHash) && r.ledger > 0
    && (r.exception === null || r.exception === "LATE" || r.exception === "UNBOUND") ? r : null;
}

export const EXCEPTION_LABEL: Record<PaymentException, string> = {
  UNDER: "Underpaid", OVER: "Overpaid", WRONG_ASSET: "Wrong asset", WRONG_RECIPIENT: "Wrong address",
  LATE: "Arrived late", DUPLICATE: "Duplicate payment", AFTER_VOID: "After void", UNBOUND: "Not tied to this invoice",
};

export type { Resolution };

export interface Advice {
  what: string;
  todo: string;
  actions: readonly Resolution[];
}

/** What each kind of money that did not pay an invoice means, and what the business can do about it. */
export const EXCEPTION_ADVICE: Record<PaymentException, Advice> = {
  UNDER: {
    what: "This payment is less than the invoice amount. It does not pay the invoice.",
    todo: "Ask the payer for the rest outside this page, refund this payment on the ledger, or keep it recorded as it is. The invoice stays unpaid.",
    actions: ["REFUND", "KEEP"],
  },
  OVER: {
    what: "This payment is more than the invoice amount. It does not pay the invoice.",
    todo: "Refund it or the excess on the ledger, or keep it recorded as it is. The invoice stays unpaid until an exact payment is recorded.",
    actions: ["REFUND", "KEEP"],
  },
  WRONG_ASSET: {
    what: "This payment used a different asset than the invoice names. It does not pay the invoice.",
    todo: "Refund it on the ledger, or keep it recorded as it is. The invoice stays unpaid.",
    actions: ["REFUND", "KEEP"],
  },
  WRONG_RECIPIENT: {
    what: "This payment did not go to the invoice's receiving address.",
    todo: "It is not money this invoice's address received, so it cannot pay the invoice. Keep a record that it was seen and settle it with the payer outside this page.",
    actions: ["KEEP"],
  },
  LATE: {
    what: "This payment arrived after the invoice expired.",
    todo: "It does not pay the invoice unless you accept it. Accept it if the exact amount of the right asset reached the signed address; refund it on the ledger; or keep it recorded as it is.",
    actions: ["ACCEPT", "REFUND", "KEEP"],
  },
  DUPLICATE: {
    what: "The invoice was already paid by another payment. This one is extra.",
    todo: "Do not count it again. Refund it on the ledger, or keep it recorded as acknowledged.",
    actions: ["REFUND", "KEEP"],
  },
  AFTER_VOID: {
    what: "This payment arrived after the invoice was voided.",
    todo: "Voiding did not cancel money already sent. Refund it on the ledger, or keep it recorded as acknowledged.",
    actions: ["REFUND", "KEEP"],
  },
  UNBOUND: {
    what: "The amount, asset and address match, but the payment carries no reference tying it to this invoice.",
    todo: "Accept it only after checking with the payer that it was for this invoice; otherwise refund it on the ledger or keep it recorded as acknowledged.",
    actions: ["ACCEPT", "REFUND", "KEEP"],
  },
};

export const exceptionAdvice = (exception: PaymentException): Advice => EXCEPTION_ADVICE[exception];

/** How long the server holds an invoice for a member who has started but not signed. */
export { HOLD_SECONDS };

// ---- Member payment: the existing payment check, against the invoice ----

export interface MemberPaymentInput {
  checkout: CheckoutDto;
  payment: PaymentDto;
  payload: PaymentSigningPayload;
  asked: Asked;
  /** Which attempt at this invoice the server said this is. Together with the signed invoice it fixes the payment's ID. */
  attempt: number;
  account: string | null;
  now: number;
  host?: string;
}

/**
 * The ID the payment of this signed invoice must have. The member's signature carries it, so it says which invoice the
 * approval pays; it is recomputed from the descriptor shown, never taken from the server.
 */
export const paymentIdFor = async (descriptor: InvoiceDescriptor, attempt: number): Promise<string> =>
  invoicePaymentId(await descriptorDigest(descriptor), attempt);

/** The payment asked for against the signed invoice, then the shared check of what the signer would sign. */
export async function checkMemberInvoicePayment(input: MemberPaymentInput): Promise<Checked> {
  const { checkout, payment, payload, asked, account, now } = input;
  const check = await verifyCheckout(checkout);
  if (check.problems.length) throw new Mismatch(check.problems);
  const d = checkout.descriptor;
  const code = assetCodeOf(d.assetId);
  if (!code) throw new Mismatch(["This invoice's asset is not one this page can check, so nothing is signed."]);
  const problems: string[] = [];
  // `checkPayment` then holds the entry to sign to this payment's ID.
  const id = await paymentIdFor(d, input.attempt);
  if (payment.id !== id || payload.paymentId !== id) problems.push("The payment's ID is not the one this invoice gives, so signing it could pay something else.");
  if (payment.kind !== "PAYMENT") problems.push("The request is for another kind of payment.");
  // A receiving address that is a member's own account is named as that person; the address is what counts.
  if (payment.payee.type === "GROUP" || payment.payee.address !== d.recipient.address) problems.push("It does not pay the invoice's signed receiving address.");
  if (payment.asset !== code) problems.push("It is not in the invoice's asset.");
  if (payment.amountAtoms !== d.amountAtoms) problems.push("It is not for the invoice's exact amount.");
  if (payment.source.type !== "ACCOUNT") problems.push("It does not pay from your account.");
  if (account !== null && payment.source.address !== account) problems.push("It does not pay from your account.");
  if (asked.address !== d.recipient.address || asked.asset !== code || asked.atoms !== d.amountAtoms) problems.push("What you asked for differs from the invoice.");
  if (problems.length) throw new Mismatch(problems);
  return checkPayment(payload, { payment, asked, account, vault: null, now }, input.host);
}

export const memberAsked = (checkout: CheckoutDto, feeMode: AssetCode, maxFeeAtoms: string): Asked => ({
  kind: "PAYMENT", invoice: true, asset: assetCodeOf(checkout.descriptor.assetId) ?? "XLM", atoms: checkout.descriptor.amountAtoms, feeMode, maxFeeAtoms, wallet: null,
  address: checkout.descriptor.recipient.address,
});

export interface PaidCheck {
  paid: boolean;
  problems: string[];
}

/** Paid, for a member: the invoice reads paid and this very payment is confirmed with the invoice's exact facts. */
export async function memberPaid(checkout: CheckoutDto, payment: PaymentDto, intentId: string, account: string | null): Promise<PaidCheck> {
  const check = await verifyCheckout(checkout);
  if (check.problems.length) return { paid: false, problems: check.problems };
  const d = checkout.descriptor;
  const code = assetCodeOf(d.assetId);
  const problems: string[] = [];
  if (checkout.status !== "PAID") problems.push("The invoice does not read paid.");
  else if (checkoutReceipt(checkout)?.txHash !== payment.txHash) problems.push("The invoice's receipt is not for this payment.");
  if (payment.id !== intentId) problems.push("That is not the payment started here.");
  if (payment.state !== "CONFIRMED") problems.push("The payment is not confirmed.");
  if (payment.kind !== "PAYMENT") problems.push("It is another kind of payment.");
  if (payment.payee.address !== d.recipient.address) problems.push("It paid another address than the invoice's.");
  if (!code || payment.asset !== code) problems.push("It paid in another asset than the invoice's.");
  if (payment.amountAtoms !== d.amountAtoms) problems.push("It paid another amount than the invoice's.");
  if (account !== null && payment.source.address !== account) problems.push("It did not come from your account.");
  if (!payment.txHash || !/^[0-9a-f]{64}$/.test(payment.txHash)) problems.push("It has no transaction hash.");
  return { paid: problems.length === 0, problems };
}

const INTENT_PREFIX = "sync.invoice.intent.";

/**
 * Remembers which invoice a payment was started for. False when this tab already started the same payment for another
 * invoice: one approval pays once, and its success must not be shown as a second invoice's.
 */
export function bindIntent(intentId: string, descriptorHash: string): boolean {
  try {
    const kept = sessionStorage.getItem(`${INTENT_PREFIX}${intentId}`);
    if (kept !== null) return kept === descriptorHash;
    sessionStorage.setItem(`${INTENT_PREFIX}${intentId}`, descriptorHash);
    return true;
  } catch {
    return false;
  }
}

// ---- An approval already given: no second attempt while it can still be used ----

export const APPROVED_PREFIX = "sync.invoice.approved.";
/** A guest's approval ends at a time: how far the browser's clock may run ahead of the network's. */
const CLOCK_SLACK_MS = 30_000;
/** What an approval can be used until: a ledger for a passkey's, a time for a wallet's transaction. Never the signature or personal data. */
export interface KeptApproval { ledger?: number; until?: number; intent?: string }
/** Fallback when browser storage is blocked, so this tab still remembers an approval it gave. */
const keptInMemory = new Map<string, KeptApproval>();

function parseKeptApproval(raw: string | null): KeptApproval | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const out: KeptApproval = {};
    if (typeof parsed.ledger === "number" && Number.isSafeInteger(parsed.ledger) && parsed.ledger > 0) out.ledger = parsed.ledger;
    if (typeof parsed.until === "number" && Number.isFinite(parsed.until) && parsed.until > 0) out.until = parsed.until;
    if (typeof parsed.intent === "string" && /^[0-9a-f]{64}$/.test(parsed.intent)) out.intent = parsed.intent;
    return out.ledger !== undefined || out.until !== undefined ? out : null;
  } catch {
    return null;
  }
}

/** Shared across tabs via localStorage (only expiry numbers and derived payment id; never a signature or personal data). */
export function keptApproval(descriptorHash: string): KeptApproval | null {
  if (!descriptorHash) return null;
  let stored: KeptApproval | null = null;
  try { stored = parseKeptApproval(localStorage.getItem(`${APPROVED_PREFIX}${descriptorHash}`)); } catch { stored = null; }
  const mem = keptInMemory.get(descriptorHash) ?? null;
  if (!stored) return mem;
  if (!mem) return stored;
  const ledger = stored.ledger !== undefined && mem.ledger !== undefined ? Math.max(stored.ledger, mem.ledger) : (stored.ledger ?? mem.ledger);
  const until = stored.until !== undefined && mem.until !== undefined ? Math.max(stored.until, mem.until) : (stored.until ?? mem.until);
  return {
    ...stored, ...mem,
    ...(ledger !== undefined ? { ledger } : {}),
    ...(until !== undefined ? { until } : {}),
  };
}

/** Kept across reloads and tabs. The later end of the two counts. */
export function keepApproval(descriptorHash: string, next: KeptApproval): void {
  if (!descriptorHash) return;
  const before = keptApproval(descriptorHash);
  const merged: KeptApproval = {
    ...(next.intent && /^[0-9a-f]{64}$/.test(next.intent) ? { intent: next.intent } : before?.intent ? { intent: before.intent } : {}),
    ...(before?.ledger !== undefined || next.ledger !== undefined
      ? { ledger: Math.max(before?.ledger ?? 0, next.ledger ?? 0) } : {}),
    ...(before?.until !== undefined || next.until !== undefined
      ? { until: Math.max(before?.until ?? 0, next.until ?? 0) } : {}),
  };
  try { localStorage.setItem(`${APPROVED_PREFIX}${descriptorHash}`, JSON.stringify(merged)); keptInMemory.delete(descriptorHash); }
  catch { keptInMemory.set(descriptorHash, merged); }
}

/**
 * Whether an earlier approval could still pay this invoice, by the browser's own reading and never the server's word.
 * `intent` is the payment about to be approved: the same one again pays once. Throws when the node gives no answer.
 */
export async function approvalStillUsable(descriptorHash: string, intent?: string): Promise<boolean> {
  const kept = keptApproval(descriptorHash);
  if (!kept || (intent !== undefined && kept.intent === intent)) return false;
  if (kept.until !== undefined && Date.now() <= kept.until + CLOCK_SLACK_MS) return true;
  if (kept.ledger !== undefined && (await currentLedger()) <= kept.ledger) return true;
  keptInMemory.delete(descriptorHash);
  try { localStorage.removeItem(`${APPROVED_PREFIX}${descriptorHash}`); } catch { /* it has run out either way */ }
  return false;
}

/** The invoice a payment of this tab was started for. */
export function invoiceOf(intentId: string): string | null {
  try { return sessionStorage.getItem(`${INTENT_PREFIX}${intentId}`); } catch { return null; }
}

/** Whether a member may still pay from this tab: nothing is started, and no earlier attempt is open. */
export const mayStartPayment = (checkout: CheckoutDto, paying: boolean, attempted: boolean): boolean =>
  !paying && !attempted && (checkout.status === "ISSUED" || checkout.status === "PAYMENT_PENDING");

// ---- Guest payment: decode the transaction here, before any wallet sees it ----

export class GuestTxProblem extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join(" "));
    this.problems = problems;
  }
}

export interface GuestTxDetails {
  source: string;
  feeStroops: string;
  to: string;
  asset: string;
  amountAtoms: string;
  memoHash: string | null;
  validUntil: string;
  kind: "PAYMENT" | "TRANSFER";
}

const MAX_XDR_CHARS = 200_000;
/** The service gives a guest two minutes; a signature that could be used much later is refused. */
const MAX_GUEST_LIFE_MS = 10 * 60_000;
/** The most a guest's wallet is asked to pay the network, in stroops: 0.01 XLM for a payment, 1 XLM for a token transfer. */
const MAX_FEE_STROOPS = { PAYMENT: 100_000, INVOKE: 10_000_000 } as const;

function strkey(version: number, key: Uint8Array): string {
  const data = new Uint8Array(1 + 32);
  data[0] = version;
  data.set(key, 1);
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  const all = new Uint8Array(35);
  all.set(data);
  all[33] = crc & 0xff;
  all[34] = crc >> 8;
  let bits = 0, held = 0, out = "";
  for (const byte of all) {
    held = ((held << 8) | byte) & 0xffff;
    for (bits += 8; bits >= 5; bits -= 5) out += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(held >> (bits - 5)) & 31];
  }
  return out;
}
const gAddress = (key: Uint8Array): string => strkey(6 << 3, key);
const cAddress = (key: Uint8Array): string => strkey(2 << 3, key);

interface ScVal { t: string; v?: string; list?: ScVal[]; fields?: [ScVal, ScVal][]; address?: { kind: "G" | "C"; address: string } }
type GuestOp =
  | { kind: "PAYMENT"; to: string; asset: "native" | { code: string; issuer: string }; amount: bigint }
  | { kind: "INVOKE"; contract: string; fn: string; args: ScVal[] };

interface DecodedTx {
  hash: string;
  source: string;
  fee: number;
  sequence: bigint;
  maxTime: bigint | null;
  memoHash: string | null;
  memoType: string;
  operations: GuestOp[];
}

/** One narrow XDR reader for a guest's transaction. Any shape this page does not expect refuses instead of guessing. */
function decodeGuestTx(xdrBase64: string, networkIdBytes: Uint8Array): Promise<DecodedTx> {
  return (async () => {
    const bad = (why: string): never => { throw new Error(`XDR_${why}`); };
    if (typeof xdrBase64 !== "string" || xdrBase64.length === 0 || xdrBase64.length > MAX_XDR_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(xdrBase64) || xdrBase64.length % 4 !== 0) bad("FORMAT");
    let binary: string;
    try { binary = atob(xdrBase64); } catch { return bad("FORMAT"); }
    const data = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    let at = 0;
    const take = (n: number): Uint8Array => {
      if (!Number.isInteger(n) || n < 0 || at + n > data.length) return bad("SHORT");
      const out = data.slice(at, at + n); at += n; return out;
    };
    const u32 = (): number => { const b = take(4); return ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0; };
    const i64 = (): bigint => { let v = 0n; for (const b of take(8)) v = (v << 8n) | BigInt(b); return BigInt.asIntN(64, v); };
    const u64 = (): bigint => { let v = 0n; for (const b of take(8)) v = (v << 8n) | BigInt(b); return BigInt.asUintN(64, v); };
    const bool = (): boolean => { const v = u32(); if (v !== 0 && v !== 1) return bad("BOOL"); return v === 1; };
    const padded = (n: number): Uint8Array => { const b = take(n); take((4 - (n % 4)) % 4); return b; };
    const opaque = (max: number): Uint8Array => { const n = u32(); if (n > max || n > data.length - at) return bad("SIZE"); return padded(n); };
    const vec = <T,>(max: number, item: () => T): T[] => {
      const n = u32(); if (n > max) return bad("SIZE");
      const out: T[] = []; for (let i = 0; i < n; i++) out.push(item()); return out;
    };
    const text = (max: number): string => new TextDecoder().decode(opaque(max));
    const publicKey = (): void => { if (u32() !== 0) bad("KEY"); take(32); };
    const ed25519 = (): string => { const t = u32(); if (t !== 0) return bad("MUXED"); return gAddress(take(32)); };
    const scAddress = (): { kind: "G" | "C"; address: string } => {
      const t = u32();
      if (t === 0) {
        // SC_ADDRESS_TYPE_ACCOUNT holds an AccountID, whose PublicKey starts with its own type word.
        if (u32() !== 0) return bad("PUBLIC_KEY");
        return { kind: "G", address: gAddress(take(32)) };
      }
      if (t === 1) return { kind: "C", address: cAddress(take(32)) };
      return bad("SCADDRESS");
    };
    const scval = (depth = 0): ScVal => {
      if (depth > 6) return bad("DEPTH");
      const t = u32();
      switch (t) {
        case 0: return { t: "bool", v: String(bool()) };
        case 1: return { t: "void" };
        case 3: return { t: "u32", v: String(u32()) };
        case 4: return { t: "i32", v: String(u32() | 0) };
        case 5: return { t: "u64", v: String(u64()) };
        case 6: return { t: "i64", v: String(i64()) };
        case 10: { let v = 0n; for (const b of take(16)) v = (v << 8n) | BigInt(b); return { t: "i128", v: String(BigInt.asIntN(128, v)) }; }
        case 13: return { t: "bytes", v: hexOf(opaque(MAX_XDR_CHARS)) };
        case 14: return { t: "string", v: text(MAX_XDR_CHARS) };
        case 15: return { t: "symbol", v: text(1024) };
        // A vector and a map are optional in XDR: a presence word comes before the count.
        case 16: return { t: "vec", list: bool() ? vec(128, () => scval(depth + 1)) : [] };
        case 17: return { t: "map", fields: bool() ? vec(128, () => [scval(depth + 1), scval(depth + 1)] as [ScVal, ScVal]) : [] };
        case 18: return { t: "address", address: scAddress() };
        case 20: return { t: "instanceKey" };
        default: return bad("SCVAL");
      }
    };
    const ledgerKey = (): void => {
      switch (u32()) {
        case 0: publicKey(); return;
        case 1: {
          publicKey();
          const asset = u32();
          if (asset === 1) { padded(4); publicKey(); return; }
          if (asset === 2) { padded(12); publicKey(); return; }
          if (asset === 3) { take(32); return; }
          return bad("ASSET");
        }
        case 2: publicKey(); take(8); return;
        case 3: publicKey(); opaque(64); return;
        case 4: if (u32() !== 0) bad("CLAIMABLE"); take(32); return;
        case 5: take(32); return;
        case 6: scAddress(); scval(); u32(); return;
        case 7: take(32); return;
        case 8: u32(); return;
        case 9: take(32); return;
        default: return bad("LEDGERKEY");
      }
    };
    const ledgerKeyList = (): void => { vec(256, () => { ledgerKey(); return 0; }); };
    const sorobanData = (): void => {
      const ext = u32();
      if (ext === 1) vec(64, () => u32()); else if (ext !== 0) bad("SOROBAN_EXT");
      ledgerKeyList(); ledgerKeyList();
      u32(); u32(); u32();
      i64();
    };
    const timeBounds = (): bigint => {
      const min = u64();
      const max = u64();
      if (min > max) return bad("TIME_BOUNDS");
      return max;
    };
    /* Plain time bounds only. The other kind can lower the sequence required, and so let one signature freeze the account. */
    const preconditions = (): bigint | null => {
      switch (u32()) {
        case 0: return null;
        case 1: return timeBounds();
        default: return bad("PRECONDITIONS");
      }
    };
    const memo = (): { type: string; hash: string | null } => {
      switch (u32()) {
        case 0: return { type: "NONE", hash: null };
        case 1: opaque(28); return { type: "TEXT", hash: null };
        case 2: take(8); return { type: "ID", hash: null };
        case 3: return { type: "HASH", hash: hexOf(take(32)) };
        case 4: return { type: "RETURN", hash: hexOf(take(32)) };
        default: return bad("MEMO");
      }
    };
    const asset = (): "native" | { code: string; issuer: string } => {
      const type = u32();
      if (type === 0) return "native";
      if (type === 1 || type === 2) {
        const raw = take(type === 1 ? 4 : 12);
        const issuerType = u32();
        if (issuerType !== 0) bad("ISSUER");
        const issuer = gAddress(take(32));
        const end = raw.indexOf(0);
        const code = new TextDecoder().decode(end === -1 ? raw : raw.slice(0, end));
        if (!/^[A-Za-z0-9]{1,12}$/.test(code)) bad("ASSET_CODE");
        return { code, issuer };
      }
      return bad("ASSET_TYPE");
    };
    const operation = (txSource: string): GuestOp => {
      const hasSource = bool();
      if (hasSource) {
        const own = ed25519();
        if (own !== txSource) bad("OP_SOURCE");
      }
      switch (u32()) {
        case 1: {
          const to = ed25519();
          const a = asset();
          const amount = i64();
          if (amount <= 0n) bad("AMOUNT");
          return { kind: "PAYMENT", to, asset: a, amount };
        }
        case 24: {
          if (u32() !== 0) return bad("HOST_FUNCTION");
          const target = scAddress();
          if (target.kind !== "C") return bad("CONTRACT");
          const fn = text(64);
          const argsAt = at;
          const args = vec(10, () => scval());
          const call = data.slice(argsAt, at);
          // Nothing, or the source account's own approval of exactly this call with nothing under it.
          const approvals = u32();
          if (approvals > 1) return bad("AUTH");
          if (approvals === 1) {
            if (u32() !== 0) return bad("AUTH_CREDENTIALS");
            if (u32() !== 0) return bad("AUTH_FUNCTION");
            const approved = scAddress();
            const approvedFn = text(64);
            const approvedAt = at;
            vec(10, () => scval());
            if (approved.address !== target.address || approvedFn !== fn || hexOf(data.slice(approvedAt, at)) !== hexOf(call)) return bad("AUTH_OTHER_CALL");
            if (u32() !== 0) return bad("AUTH_FURTHER_CALLS");
          }
          return { kind: "INVOKE", contract: target.address, fn, args };
        }
        default: return bad("OPERATION");
      }
    };

    const envelope = u32();
    if (envelope !== 2) bad("ENVELOPE");
    const txStart = at;
    const source = ed25519();
    const fee = u32();
    const sequence = i64();
    const maxTime = preconditions();
    const m = memo();
    const operations = vec(4, () => operation(source));
    const ext = u32();
    if (ext === 1) sorobanData(); else if (ext !== 0) bad("TX_EXT");
    const txEnd = at;
    vec(20, () => { take(4); opaque(64); return 0; });
    if (at !== data.length) return bad("TRAILING");

    const preimage = new Uint8Array(networkIdBytes.length + 4 + (txEnd - txStart));
    preimage.set(networkIdBytes, 0);
    new DataView(preimage.buffer).setUint32(networkIdBytes.length, 2);
    preimage.set(data.slice(txStart, txEnd), networkIdBytes.length + 4);
    const hash = hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", preimage)));
    return { hash, source, fee, sequence, maxTime, memoHash: m.hash, memoType: m.type, operations };
  })();
}

export interface GuestPaymentCheck {
  problems: string[];
  details: GuestTxDetails | null;
}

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const ASSET_CONTRACT: Record<AssetCode, string> = {
  XLM: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  USDC: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
};

/**
 * Decodes the transaction the server handed to a guest and refuses unless it is exactly what the signed invoice says:
 * its hash, its source, one operation moving the exact asset and amount from the guest to the signed recipient with the
 * invoice's reference as memo hash, and an upper time bound of `validUntil`.
 */
export async function checkGuestPayment(payment: GuestPaymentDto, checkout: CheckoutDto, from: string,
  now = Date.now()): Promise<GuestPaymentCheck> {
  const descriptor = await verifyCheckout(checkout);
  if (descriptor.problems.length) return { problems: descriptor.problems, details: null };
  const d = checkout.descriptor;
  return checkGuestMove(payment, { recipient: d.recipient, assetId: d.assetId, amountAtoms: d.amountAtoms, reference: await referenceFor(descriptor.digest!) }, from, now);
}

/** What a guest's one transaction must do. `what` names the thing being paid in the words shown. */
export interface GuestMove { recipient: { kind: "CLASSIC_G" | "CONTRACT_C"; address: string }; assetId: string; amountAtoms: string; reference: string }

export async function checkGuestMove(payment: Pick<GuestPaymentDto, "xdr" | "txHash" | "validUntil">, d: GuestMove, from: string,
  now = Date.now(), what: "invoice" | "request" = "invoice"): Promise<GuestPaymentCheck> {
  const problems: string[] = [];
  if (!/^G[A-Z2-7]{55}$/.test(from)) problems.push("Your wallet's address is not a Stellar account address.");
  const validUntil = Date.parse(payment.validUntil);
  if (!Number.isFinite(validUntil)) problems.push("The payment's time limit cannot be read.");
  else if (!(validUntil > now)) problems.push("This payment request has expired. Ask for a new one.");
  else if (validUntil - now > MAX_GUEST_LIFE_MS) problems.push("The transaction would stay usable for far longer than a payment needs.");
  if (!/^[0-9a-f]{64}$/.test(payment.txHash)) problems.push("The transaction hash cannot be read.");
  if (problems.length) return { problems, details: null };

  const code = assetCodeOf(d.assetId);
  if (!code) return { problems: [`This ${what}'s asset is not one this page can check, so your wallet is not asked to sign.`], details: null };
  const expectedReference = d.reference;
  const networkIdBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(TESTNET_PASSPHRASE)));
  let tx: DecodedTx;
  try {
    tx = await decodeGuestTx(payment.xdr, networkIdBytes);
  } catch (error) {
    return { problems: [`The transaction cannot be read or is not a single payment (${(error as Error).message}).`], details: null };
  }

  if (tx.hash !== payment.txHash) problems.push("The transaction is not the one whose hash was given.");
  if (tx.source !== from) problems.push("The transaction is paid by another account than your wallet's.");
  if (!(validUntil > now)) problems.push("This payment request has expired.");
  const seconds = Math.floor(validUntil / 1000);
  if (tx.maxTime === null) problems.push("The transaction has no time limit.");
  else if (tx.maxTime !== BigInt(seconds)) problems.push("The transaction's time limit differs from the one shown.");
  /*
   * A sequence near the largest one would leave the account unable to send again. With plain time bounds the network
   * accepts just the account's next number, so it cannot jump; an absurd one is refused too.
   */
  if (tx.sequence <= 0n || tx.sequence >= ABSURD_SEQUENCE) problems.push("The transaction's sequence number is not one an account can have.");
  if (tx.operations.length !== 1) problems.push("The transaction must have exactly one operation.");

  const op = tx.operations[0];
  if (op && tx.fee > MAX_FEE_STROOPS[op.kind]) problems.push("The network fee your wallet would pay is far higher than this payment needs.");
  let details: GuestTxDetails | null = null;
  if (op && op.kind === "PAYMENT" && d.recipient.kind === "CLASSIC_G") {
    const assetMatches = code === "XLM" ? op.asset === "native" : op.asset !== "native" && op.asset.code === "USDC" && op.asset.issuer === USDC_ISSUER;
    if (tx.memoHash !== expectedReference) problems.push(`The transaction's memo is not this ${what}'s reference.`);
    if (op.to !== d.recipient.address) problems.push(`The payment goes to another address than the ${what}'s.`);
    if (!assetMatches) problems.push(`The payment moves another asset than the ${what}'s.`);
    if (op.amount !== BigInt(d.amountAtoms)) problems.push(`The payment is for another amount than the ${what}'s.`);
    details = {
      source: tx.source, feeStroops: String(tx.fee), to: op.to, asset: code, amountAtoms: op.amount.toString(),
      memoHash: tx.memoHash, validUntil: payment.validUntil, kind: "PAYMENT",
    };
  } else if (op && op.kind === "INVOKE" && d.recipient.kind === "CONTRACT_C") {
    // A contract call cannot carry a memo on Stellar, so nothing in this transaction names the invoice: the server finds
    // it again by its hash.
    if (tx.memoType !== "NONE") problems.push("The token transfer carries a memo, which a contract call cannot have.");
    if (op.contract !== ASSET_CONTRACT[code]) problems.push(`The contract called is not the ${what}'s asset.`);
    if (op.fn !== "transfer") problems.push("The contract call is not a transfer.");
    const [fromArg, toArg, amountArg] = op.args;
    const fromOk = op.args.length === 3 && fromArg?.t === "address" && fromArg.address?.kind === "G" && fromArg.address.address === from;
    const toOk = toArg?.t === "address" && toArg.address?.kind === "C" && toArg.address.address === d.recipient.address;
    const amountOk = amountArg?.t === "i128" && amountArg.v === d.amountAtoms;
    if (!fromOk) problems.push("The transfer is not from your wallet's address.");
    if (!toOk) problems.push(`The transfer goes to another address than the ${what}'s.`);
    if (!amountOk) problems.push(`The transfer is for another amount than the ${what}'s.`);
    details = {
      source: tx.source, feeStroops: String(tx.fee), to: d.recipient.address, asset: code, amountAtoms: amountOk ? d.amountAtoms : amountArg?.v ?? "0",
      memoHash: tx.memoHash, validUntil: payment.validUntil, kind: "TRANSFER",
    };
  } else if (op) {
    problems.push(d.recipient.kind === "CLASSIC_G" ? "The transaction is not a direct payment to the signed address." : "The transaction is not a token transfer to the signed contract address.");
  }
  return { problems, details: problems.length ? null : details };
}

/** Before submitting what the wallet returned: it must still be the exact transaction that was checked. */
export async function checkSignedGuestTx(signedXdr: string, payment: GuestPaymentDto, checkout: CheckoutDto, from: string,
  now = Date.now()): Promise<GuestPaymentCheck> {
  const check = await checkGuestPayment({ ...payment, xdr: signedXdr }, checkout, from, now);
  // The server takes no more than this, and no one-payment transaction comes near it.
  if (signedXdr.length > 16_000) check.problems.push("The signed transaction is too large to hand over.");
  return check;
}

export type GuestReceipt = NonNullable<GuestStatusDto["receipt"]>;

export interface GuestVerdict extends PaidCheck {
  receipt: GuestReceipt | null;
  state: GuestStatusDto["status"];
}

/** Paid for a guest: only a verified ledger receipt that settles this invoice's exact signed facts. */
export async function verifyGuestStatus(status: GuestStatusDto, checkout: CheckoutDto, txHash: string, from: string): Promise<GuestVerdict> {
  const check = await verifyCheckout(checkout);
  if (check.problems.length) return { paid: false, problems: check.problems, receipt: null, state: status.status };
  const d = checkout.descriptor;
  const problems: string[] = [];
  if (status.txHash !== txHash) problems.push("The status is for another transaction than the one this page handed out.");
  const receipt = status.receipt;
  if (status.status === "CONFIRMED") {
    if (!receipt) problems.push("The payment is confirmed, but no ledger receipt was returned yet.");
    else {
      if (receipt.txHash !== txHash) problems.push("The receipt is for another transaction.");
      if (!receipt.settles) problems.push("The ledger receipt says this payment did not pay the invoice.");
      if (receipt.exception !== null) problems.push(`The ledger receipt records an exception: ${EXCEPTION_LABEL[receipt.exception]}.`);
      if (receipt.toAddress !== d.recipient.address) problems.push("The receipt went to another address than the invoice's.");
      if (receipt.assetId !== d.assetId) problems.push("The receipt is in another asset than the invoice's.");
      if (receipt.amountAtoms !== d.amountAtoms) problems.push("The receipt is for another amount than the invoice's.");
      if (receipt.fromAddress !== from) problems.push("The receipt came from another address than your wallet's.");
      if (!(receipt.ledger > 0)) problems.push("The receipt has no ledger.");
    }
  } else {
    problems.push(status.status === "FAILED" ? "The transaction failed on the ledger and moved nothing."
      : status.status === "EXPIRED" ? "The payment ran out of time." : "The payment is still being checked.");
  }
  return { paid: status.status === "CONFIRMED" && problems.length === 0, problems, receipt, state: status.status };
}

// ---- The guest's own attempt key, kept apart from the token ----

const ATTEMPT_PREFIX = "sync.invoice.guest.";

/** 32 random bytes for one invoice, kept in this tab only so the payer can find their own payment again. */
export function guestAttemptKey(descriptorHash: string): string {
  const key = `${ATTEMPT_PREFIX}${descriptorHash}`;
  try {
    const kept = sessionStorage.getItem(key);
    if (kept && /^[A-Za-z0-9_-]{43}$/.test(kept)) return kept;
  } catch { /* a private window may keep no storage; the key then lasts for this page only */ }
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const made = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  try { sessionStorage.setItem(key, made); } catch { /* as above */ }
  return made;
}

/** A failed or expired attempt is over: the next one gets a fresh key so the old status is not mistaken for it. */
export function forgetGuestAttemptKey(descriptorHash: string): void {
  try { sessionStorage.removeItem(`${ATTEMPT_PREFIX}${descriptorHash}`); } catch { /* nothing was kept */ }
}

// ---- What this tab has sent, so that a reload does not forget it ----

export interface SentGuestPayment {
  from: string;
  txHash: string;
}

const SENT_PREFIX = "sync.invoice.sent.";

/** The payer's address and the transaction hash only: never the checkout token. */
export function rememberSent(descriptorHash: string, sent: SentGuestPayment): void {
  try { sessionStorage.setItem(`${SENT_PREFIX}${descriptorHash}`, JSON.stringify(sent)); } catch { /* shown until the page is left */ }
}

export function sentFor(descriptorHash: string): SentGuestPayment | null {
  try {
    const kept = z.object({ from: z.string().regex(/^G[A-Z2-7]{55}$/), txHash: z.string().regex(/^[0-9a-f]{64}$/) })
      .safeParse(JSON.parse(sessionStorage.getItem(`${SENT_PREFIX}${descriptorHash}`) ?? "null"));
    return kept.success ? kept.data : null;
  } catch {
    return null;
  }
}

export function forgetSent(descriptorHash: string): void {
  try { sessionStorage.removeItem(`${SENT_PREFIX}${descriptorHash}`); } catch { /* nothing was kept */ }
}

// ---- Signing helpers shared with the passkey code ----

export type { AuthorisePaymentRequest };
