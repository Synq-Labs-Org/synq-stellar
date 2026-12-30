/**
 * A made-up business, invoice and checkout. The descriptor is signed here, in the page, with a throwaway key and for
 * this page's own address, so that the app's real checks of hashes and of the issuer's signature run on them.
 */
import {
  descriptorSchema, encodeDescriptor, referenceText, termsText,
  type BusinessDto, type CheckoutDto, type InvoiceDescriptor, type InvoiceDto, type InvoicePaymentDto,
} from "@sync-stellar/invoices/wire";
import { TESTNET_NETWORK_ID } from "../src/lib/network.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { ADA, ago, HASH, LONG_GROUP, RAVI, TX } from "./example.ts";
import { onlyInTheBook } from "./guard.ts";

export const BUSINESS = "11111111-1111-4111-8111-111111111111";
export const INVOICE = "22222222-2222-4222-8222-222222222222";
export const PAYMENT = "33333333-3333-4333-8333-333333333333";
export const RECIPIENT = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
export const TOKEN = "t".repeat(43);
export const LONG_BUSINESS = LONG_GROUP.slice(0, 80);
const DETAILS = "Two rounds of changes.\nFinal files in PNG and SVG.";

export const business = (over: Partial<BusinessDto> = {}): BusinessDto => ({
  id: BUSINESS, name: "Ada Studio", roles: ["OWNER", "BILLING", "WALLET"], createdAt: ago(9000), verified: false,
  receiving: { kind: "CLASSIC_G", address: RECIPIENT, bindingVersion: 1 },
  members: [{ userId: ADA, roles: ["OWNER", "BILLING", "WALLET"] }, { userId: RAVI, roles: ["VIEWER"] }], ...over,
});

const hex = (bytes: ArrayBuffer | Uint8Array): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const utf8 = (text: string) => new TextEncoder().encode(text);
const sha = async (bytes: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const b64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

/** WebCrypto gives r and s side by side; a passkey gives them DER encoded, which is what the check reads. */
function der(raw: Uint8Array): Uint8Array {
  const integer = (part: Uint8Array): number[] => {
    let at = 0;
    while (at < part.length - 1 && part[at] === 0) at++;
    const body = [...part.subarray(at)];
    if (body[0]! & 0x80) body.unshift(0);
    return [0x02, body.length, ...body];
  };
  const all = [...integer(raw.subarray(0, 32)), ...integer(raw.subarray(32))];
  return new Uint8Array([0x30, all.length, ...all]);
}

async function issue(descriptor: InvoiceDescriptor): Promise<CheckoutDto["issue"]> {
  onlyInTheBook("This made-up issuer's signature");
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const client = utf8(JSON.stringify({ type: "webauthn.get", challenge: b64url(await sha(utf8(encodeDescriptor(descriptor)))), origin: location.origin, crossOrigin: false }));
  const auth = new Uint8Array([...await sha(utf8(location.hostname)), 0x05, 0, 0, 0, 1]);
  const signed = new Uint8Array([...auth, ...await sha(client)]);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, signed));
  return {
    publicKey: b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    authenticatorData: b64url(auth), clientDataJSON: b64url(client), signature: b64url(der(signature)), tie: "SERVER_ASSERTED",
  };
}

export interface Terms { title?: string; details?: string | null; name?: string; atoms?: string; expired?: boolean; asset?: "XLM" | "USDC" }

export async function signed({ title = "Logo design", details = DETAILS, name = "Ada Studio", atoms = "125000000", expired = false, asset = "XLM" }: Terms = {}) {
  const salt = "ab".repeat(32);
  // Open for exactly the week a draft asks for, so that the issuer's check of the two agrees.
  const week = 604_800_000;
  const issued = Date.now() - (expired ? week + 3_600_000 : 3_600_000);
  const descriptor = descriptorSchema.parse({
    version: 1, invoiceId: INVOICE, revision: 1, businessId: BUSINESS, businessName: name, number: 42,
    networkId: TESTNET_NETWORK_ID, recipient: { kind: "CLASSIC_G", address: RECIPIENT, bindingVersion: 1 },
    assetId: ASSET_IDS[asset], amountAtoms: atoms, issuedAt: new Date(issued).toISOString(), expiresAt: new Date(issued + week).toISOString(),
    salt, termsHash: hex(await sha(utf8(termsText(salt, title, details)))),
  });
  const digest = hex(await sha(utf8(encodeDescriptor(descriptor))));
  return { descriptor, digest, reference: hex(await sha(utf8(referenceText(digest)))), title, details };
}

export async function checkout(over: Partial<CheckoutDto> = {}, terms: Terms = {}): Promise<CheckoutDto> {
  const { descriptor: d, digest, reference, title, details } = await signed(terms);
  return {
    businessName: d.businessName, verified: false, number: d.number, title, details, networkId: d.networkId,
    assetId: d.assetId, amountAtoms: d.amountAtoms, recipient: d.recipient, expiresAt: d.expiresAt, status: "ISSUED",
    descriptor: d, descriptorHash: digest, reference, guestCheckout: true, issue: await issue(d), receipt: null, heldUntil: null, arrivals: null, ...over,
  };
}

export async function invoice(over: Partial<InvoiceDto> = {}, terms: Terms = {}): Promise<InvoiceDto> {
  const { descriptor: d, digest, reference, title, details } = await signed(terms);
  return {
    id: d.invoiceId, businessId: d.businessId, number: d.number, revision: d.revision, replaces: null, title, details, expiresInSeconds: 604_800,
    assetId: d.assetId, amountAtoms: d.amountAtoms, createdAt: d.issuedAt, issuedAt: d.issuedAt, expiresAt: d.expiresAt, status: "ISSUED",
    descriptor: d, descriptorHash: digest, reference, payments: [], openExceptions: 0, links: [], notice: null, bridgeLateUntil: null, ...over,
  };
}

export const draft = (over: Partial<InvoiceDto> = {}, terms: Terms = {}): Promise<InvoiceDto> =>
  invoice({ issuedAt: null, expiresAt: null, status: "DRAFT", descriptor: null, descriptorHash: null, reference: null, ...over }, terms);

export const payment = (over: Partial<InvoicePaymentDto> = {}): InvoicePaymentDto => ({
  id: PAYMENT, assetId: ASSET_IDS.XLM, amountAtoms: "125000000", fromAddress: RECIPIENT, toAddress: RECIPIENT, txHash: TX, ledger: 123456,
  paidAt: ago(30), settles: true, exception: null, resolution: null, refundTo: RECIPIENT, refundTxHash: null, note: null, ...over,
});
export { HASH };
