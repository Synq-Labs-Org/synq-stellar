/** EXAMPLE DATA for the browser preview only: businesses, invoices and a checkout. Nothing here is real. */
import { encodeDescriptor, referenceText, termsText, type CheckoutDto, type InvoiceDescriptor, type InvoiceDto, type InvoicePaymentDto } from "@sync-stellar/invoices/wire";
import { RECEIVER_CODE_HASH, SOURCE, STELLAR_USDC, receiverAddress } from "../../src/lib/invoiceArrivals.ts";
import { TESTNET_PASSPHRASE, TESTNET_NETWORK_ID } from "../../src/lib/network.ts";
import { ASSET_IDS } from "../../src/lib/requests.ts";
import { guestAttemptKey, rememberSent } from "../../src/lib/invoices.ts";
import { TX, contract, json } from "../helpers.ts";

const BUSINESS = "11111111-2222-4111-8111-111111111111";
const id = (n: number): string => `${n}${n}${n}${n}${n}${n}${n}${n}-3333-4333-8333-333333333333`;
const LONG_NAME = "Ada Example Studio for Illustration, Lettering and Very Long Business Names";
const G = `G${"BEXAMPLE".repeat(7).slice(0, 55)}`;
const at = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();

const span = (days: number) => { const now = Date.now(); return { issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + days * 86_400_000).toISOString() }; };

const sha = async (text: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

/** A passkey-shaped signature by a key made up for this page load. */
async function proofOf(d: InvoiceDescriptor): Promise<CheckoutDto["issue"]> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const hash = async (bytes: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const client = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge: b64url(await hash(new TextEncoder().encode(encodeDescriptor(d)))), origin: location.origin }));
  const auth = new Uint8Array(37);
  auth.set(await hash(new TextEncoder().encode(location.hostname)));
  auth[32] = 0x05;
  const signed = new Uint8Array([...auth, ...await hash(client)]);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, signed));
  const int = (part: Uint8Array): number[] => {
    let n = [...part];
    while (n.length > 1 && n[0] === 0 && n[1]! < 128) n = n.slice(1);
    if (n[0]! >= 128) n = [0, ...n];
    return [2, n.length, ...n];
  };
  const body = [...int(raw.subarray(0, 32)), ...int(raw.subarray(32))];
  return {
    publicKey: b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))), authenticatorData: b64url(auth), clientDataJSON: b64url(client),
    signature: b64url(new Uint8Array([0x30, body.length, ...body])), tie: "SERVER_ASSERTED",
  };
}

/** A well-formed Stellar address made of one repeated byte, so that the page's own checks accept it. */
function strkey(version: number, byte: number): string {
  const data = [version, ...new Array<number>(32).fill(byte)];
  let crc = 0;
  for (const b of data) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff; }
  const bytes = [...data, crc & 0xff, crc >> 8];
  const bits = bytes.map((b) => b.toString(2).padStart(8, "0")).join("");
  return (bits.match(/.{1,5}/g) ?? []).map((five) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(five.padEnd(5, "0"), 2)]).join("");
}
const word = (value: bigint | string): string => (typeof value === "bigint" ? value.toString(16) : value.replace(/^0x/, "")).toLowerCase().padStart(64, "0");

/** `?checkout=arrival`: a USDC invoice that can also be paid from another chain, with calls that pass this page's own reading. */
async function arrival(checkout: CheckoutDto): Promise<[CheckoutDto, [RegExp, () => Response][]]> {
  const atoms = 125_000_000n;
  const recipient = { kind: "CLASSIC_G" as const, address: strkey(6 << 3, 3), bindingVersion: 1 };
  const d: InvoiceDescriptor = { ...checkout.descriptor, assetId: ASSET_IDS.USDC, recipient };
  const digest = await sha(encodeDescriptor(d));
  const reference = await sha(referenceText(digest));
  const offered: CheckoutDto = { ...checkout, assetId: d.assetId, recipient, descriptor: d, descriptorHash: digest, reference, issue: await proofOf(d),
    arrivals: { sourceDomain: SOURCE.domain, sourceName: "Arc testnet", sourceToken: SOURCE.usdc, minutes: 16, maxHours: 6 } };
  const recovery = strkey(6 << 3, 7);
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const receiver = { deployer: strkey(6 << 3, 9), salt: "", networkPassphrase: TESTNET_PASSPHRASE, codeHash: RECEIVER_CODE_HASH, asset: STELLAR_USDC,
    recipient: recipient.address, claimId: reference, minAtoms: String(atoms), maxAtoms: String(atoms), recovery, expiresAt };
  const made = await receiverAddress(receiver);
  const address = contractOf(made.id);
  const hex = (text: string) => [...text].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  const hook = `${"0".repeat(56)}${address.length.toString(16).padStart(8, "0")}${hex(address)}${reference}`;
  const forwarder = "3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e";
  const burnData = `0x779b432d${[atoms / 10n, 27n, forwarder, SOURCE.usdc, forwarder, 0n, 2000n, 0x100n].map(word).join("")}${word(BigInt(hook.length / 2))}${hook.padEnd(Math.ceil(hook.length / 64) * 64, "0")}`;
  const id = "ab".repeat(32);
  const lines = [`From Arc testnet (chain ${SOURCE.chainId}).`, `Money that arrives later comes back to ${recovery}.`];
  const quote = { id, canBurn: true, reason: null, pair: { id: "arc-testnet:stellar-testnet", flag: "bridge.arc-testnet-stellar-testnet", status: "VERIFIED_FLAG_OFF" },
    claimId: reference, expiresAt, summary: { lines, sourceChainId: SOURCE.chainId, burnAmountAtoms: String(atoms), burnAmountCctp: String(atoms / 10n), maxFeeAtoms: "0",
      minReceivedAtoms: String(atoms), recipientType: "RECEIVER_CONTRACT", recipientAddress: address, payee: recipient.address, recovery, irreversible: true,
      receiver: { ...receiver, salt: made.salt } } };
  const burn = { id, chainId: SOURCE.chainId, approve: { to: SOURCE.usdc, data: `0x095ea7b3${word(SOURCE.tokenMessenger)}${word(atoms / 10n)}` },
    burn: { to: SOURCE.tokenMessenger, data: burnData }, expiresAt, lines };
  const status = { id, kind: "INVOICE", state: "AWAITING_SOURCE", claimId: reference, amountAtoms: String(atoms), minReceivedAtoms: String(atoms), recipient: address,
    payee: recipient.address, recovery, expiresAt, sources: [], creditTxHash: null, creditedAtoms: null, recoveries: [], note: null, outlook: null };
  return [offered, [
    [/\/v1\/checkout\/arrival\/latest$/, () => json({ arrival: null })],
    [/\/v1\/checkout\/arrival$/, () => json(quote)],
    [/\/v1\/checkout\/arrival\/burn$/, () => json(burn)],
    [/\/v1\/checkout\/arrival\/source$/, () => json({ ok: true })],
    [/\/v1\/checkout\/arrival\/status$/, () => json(status)],
  ]];
}

function contractOf(hexId: string): string {
  const data = [2 << 3, ...(hexId.match(/../g) ?? []).map((pair) => parseInt(pair, 16))];
  let crc = 0;
  for (const b of data) { crc ^= b << 8; for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff; }
  const bits = [...data, crc & 0xff, crc >> 8].map((b) => b.toString(2).padStart(8, "0")).join("");
  return (bits.match(/.{1,5}/g) ?? []).map((five) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(five.padEnd(5, "0"), 2)]).join("");
}

async function invoice(n: number, status: InvoiceDto["status"], title: string, atoms: string, more: Partial<InvoiceDto> = {}): Promise<InvoiceDto> {
  const salt = "ab".repeat(32);
  const details = n === 1 ? "Two rounds of changes.\nFinal files in PNG and SVG." : null;
  const d: InvoiceDescriptor = {
    version: 1, invoiceId: id(n), revision: 1, businessId: BUSINESS, businessName: LONG_NAME, number: n, networkId: TESTNET_NETWORK_ID,
    recipient: { kind: "CLASSIC_G", address: G, bindingVersion: 1 }, assetId: ASSET_IDS.XLM, amountAtoms: atoms, issuedAt: at(-1), expiresAt: at(6), salt,
    termsHash: await sha(termsText(salt, title, details)),
  };
  const digest = await sha(encodeDescriptor(d));
  const draft = status === "DRAFT";
  return {
    id: d.invoiceId, businessId: BUSINESS, number: n, revision: 1, replaces: null, title, details, expiresInSeconds: 604_800, assetId: d.assetId, amountAtoms: atoms, createdAt: at(-2),
    issuedAt: draft ? null : d.issuedAt, expiresAt: draft ? null : d.expiresAt, status, descriptor: draft ? null : d, descriptorHash: draft ? null : digest,
    reference: draft ? null : await sha(referenceText(digest)), payments: [], openExceptions: 0, notice: null, bridgeLateUntil: null, links: draft ? [] : [{ id: id(9), createdAt: at(-1), revoked: false }], ...more,
  };
}

const payment = (over: Partial<InvoicePaymentDto>): InvoicePaymentDto => ({
  id: id(7), assetId: ASSET_IDS.XLM, amountAtoms: "125000000", fromAddress: contract("C"), toAddress: G, txHash: TX, ledger: 6397600, paidAt: at(-0.5),
  settles: true, exception: null, resolution: null, refundTo: contract("C"), refundTxHash: null, note: null, ...over,
});

export async function businessReplies(): Promise<[RegExp, () => Response][]> {
  const paid = await invoice(2, "PAID", "Poster series, spring", "125000000", {
    openExceptions: 1,
    payments: [payment({}), payment({ id: id(8), amountAtoms: "25000000", settles: false, exception: "DUPLICATE" })],
  });
  const open = await invoice(1, "ISSUED", "Logo design", "125000000");
  const huge = await invoice(3, "ISSUED", `Retainer_for_the_whole_of_next_year_${"with_no_spaces_".repeat(4)}`, "1234567890123456789");
  const draft = await invoice(4, "DRAFT", "Sketches", "50000000");
  const business = {
    id: BUSINESS, name: LONG_NAME, roles: ["OWNER", "BILLING", "WALLET"], createdAt: at(-30), verified: false,
    receiving: { kind: "CLASSIC_G", address: G, bindingVersion: 1 }, members: [{ userId: `${"a".repeat(8)}-1111-4111-8111-${"a".repeat(12)}`, roles: ["OWNER", "BILLING", "WALLET"] }],
  };
  const d = open.descriptor!;
  // The draft's signing payload, as the server would prepare it: open for seven days from now.
  const toSign: InvoiceDescriptor = { ...d, invoiceId: draft.id, number: 4, amountAtoms: draft.amountAtoms, ...span(7),
    termsHash: await sha(termsText(d.salt, draft.title, draft.details)) };
  const toSignDigest = await sha(encodeDescriptor(toSign));
  const checkout: CheckoutDto = {
    businessName: d.businessName, verified: false, number: d.number, title: open.title, details: open.details, networkId: d.networkId, assetId: d.assetId,
    amountAtoms: d.amountAtoms, recipient: d.recipient, expiresAt: d.expiresAt, status: "ISSUED", descriptor: d, descriptorHash: open.descriptorHash!,
    reference: open.reference!, issue: await proofOf(d), receipt: null, guestCheckout: true, heldUntil: null, arrivals: null,
  };
  const paidCheckout: CheckoutDto = { ...checkout, status: "PAID", receipt: { assetId: d.assetId, amountAtoms: d.amountAtoms, toAddress: G, txHash: TX, ledger: 6397600, paidAt: at(-0.1), exception: null } };
  // `?checkout=paid` shows a link that is already paid; `?checkout=altered` one whose amount was changed after signing.
  const shown = new URLSearchParams(location.search).get("checkout");
  const [other, otherReplies] = shown === "arrival" ? await arrival(checkout) : [null, []];
  // `?checkout=sent` is a guest's payment still being checked, `sent-paid` one the ledger has settled.
  const sent = shown === "sent" || shown === "sent-paid";
  const from = strkey(6 << 3, 7);
  // Kept as the checkout is read, which is after the preview has emptied this tab's storage.
  const keepSent = (): void => { if (sent) { guestAttemptKey(checkout.descriptorHash); rememberSent(checkout.descriptorHash, { from, txHash: TX }); } };
  return [
    ...otherReplies,
    [/\/v1\/checkout\/guest\/status$/, () => json(shown === "sent-paid"
      ? { status: "CONFIRMED", sent: true, txHash: TX, receipt: { txHash: TX, settles: true, exception: null, toAddress: G, assetId: d.assetId, amountAtoms: d.amountAtoms, fromAddress: from, ledger: 6397600, paidAt: at(-0.01) } }
      : { status: "AWAITING_PAYMENT", sent: true, txHash: TX, receipt: null })],
    [/\/v1\/businesses$/, () => json({ businesses: [business] })],
    [/\/v1\/businesses\/[^/]+$/, () => json(business)],
    [/\/businesses\/[^/]+\/invoices$/, () => json(location.hash.endsWith("/new") ? draft : { invoices: [huge, paid, open, draft] })],
    [/\/businesses\/[^/]+\/audit$/, () => json({ entries: [{ action: "INVOICE_ISSUED", actorId: business.members[0]!.userId, subjectId: open.id, detail: {}, at: at(-1) }] })],
    [new RegExp(`/v1/invoices/${paid.id}$`), () => json(paid)],
    [new RegExp(`/v1/invoices/${open.id}$`), () => json(open)],
    [new RegExp(`/v1/invoices/${huge.id}$`), () => json(huge)],
    [new RegExp(`/v1/invoices/${draft.id}$`), () => json(draft)],
    [/\/v1\/invoices\/[^/]+\/links$/, () => json({ linkId: id(6), token: "example".padEnd(43, "0") })],
    [/\/v1\/invoices\/[^/]+\/signing-payload$/, () => json({ descriptor: toSign, digest: toSignDigest })],
    [/\/v1\/checkout$/, () => (keepSent(), json(other ?? (shown === "paid" ? paidCheckout : shown === "altered" ? { ...checkout, amountAtoms: "1" } : checkout)))],
  ];
}

