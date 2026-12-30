/**
 * LOCAL_UNIT. The browser-side gates of businesses and invoices: descriptor digests, terms, references, issued
 * payments and the guest's unsigned transaction. Transactions are real Stellar SDK ones built in the test; no network,
 * wallet or authenticator takes part.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentDto } from "@sync-stellar/schemas";
import { encodeDescriptor, referenceText, termsText, type GuestStatusDto as GuestStatus, type InvoiceDescriptor } from "@sync-stellar/invoices/wire";
import {
  assetCodeOf, checkGuestPayment, checkMemberInvoicePayment, descriptorDigest, invoiceVerdict, memberAsked, memberPaid, referenceFor,
  bindIntent, forgetCheckoutToken, settlingPayment, takeCheckoutToken, termsDigest, verifyCheckout, verifyGuestStatus, verifyInvoice, verifyPayment, verifySigningPayload,
} from "../src/lib/invoices.ts";
import { Mismatch } from "../src/lib/paymentCheck.ts";
import { setPaymentPins } from "../src/lib/pins.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { nodeAt } from "./ledger-fixture.ts";
import {
  ATOMS_12_5, DETAILS, GUEST, GUEST_KEY, OTHER_G, OTHER_RECIPIENT_C, OTHER_USER, PAYMENT, RECIPIENT_C, RECIPIENT_G,
  STRANGER, TITLE, TX_HASH, USDC_CONTRACT, XLM_CONTRACT, businessOf, checkoutOf, memberIntentId, classicPayment, contractTransfer, descriptorOf,
  draftInvoiceOf, guestPaymentOf, hashesOf, invoiceOf, paymentRowOf, receiptOf, sha,
} from "./business-fixtures.ts";
import { FRIEND, MEMBER as MEMBER_CONTRACT, NOW as WORLD_NOW, PINS, world } from "./payment-fixtures.ts";

// The payments fixtures open server modules that a browser-like run cannot; only the shapes are used here.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));

beforeEach(() => {
  setPaymentPins(PINS);
  nodeAt();
  // The page whose site the issuer's passkey assertion must name.
  if (!globalThis.location) vi.stubGlobal("location", { hostname: "localhost", origin: "http://localhost" });
});
afterEach(() => vi.restoreAllMocks());

describe("what the browser recomputes from a signed descriptor", () => {
  it("matches the shared encoder, terms text and reference text", async () => {
    const d = descriptorOf();
    expect(await descriptorDigest(d)).toBe(sha(encodeDescriptor(d)));
    expect(await termsDigest(d.salt, TITLE, DETAILS)).toBe(sha(termsText(d.salt, TITLE, DETAILS)));
    expect(await referenceFor(sha(encodeDescriptor(d)))).toBe(sha(referenceText(sha(encodeDescriptor(d)))));
  });

  it("accepts an honest checkout", async () => {
    expect((await verifyCheckout(checkoutOf())).problems).toEqual([]);
  });

  it.each([
    ["business name", { businessName: "Ada Studi0" }],
    ["amount", { amountAtoms: "125000001" }],
    ["asset", { assetId: "stellar:other" }],
    ["recipient address", { recipient: { kind: "CLASSIC_G" as const, address: OTHER_G, bindingVersion: 1 } }],
    ["recipient version", { recipient: { kind: "CLASSIC_G" as const, address: RECIPIENT_G, bindingVersion: 2 } }],
    ["network", { networkId: "00".repeat(32) }],
    ["expiry", { expiresAt: "2026-12-31T09:00:00.000Z" }],
    ["title", { title: "Something else" }],
    ["details", { details: "Pay this instead." }],
    ["reference", { reference: "11".repeat(32) }],
    ["digest", { descriptorHash: "22".repeat(32) }],
    ["number", { number: 43 }],
  ] as [string, Record<string, unknown>][])("refuses a checkout whose %s differs from the signed descriptor", async (_name, change) => {
    const checkout = { ...checkoutOf(), ...change };
    expect((await verifyCheckout(checkout as ReturnType<typeof checkoutOf>)).problems.length).toBeGreaterThan(0);
  });

  it("refuses a checkout whose signed descriptor was altered after its digest was taken", async () => {
    const d = descriptorOf();
    const checkout = checkoutOf(d);
    const altered = { ...d, amountAtoms: "1" };
    expect((await verifyCheckout({ ...checkout, descriptor: altered })).problems).toContain("The invoice's digest does not match its signed details.");
  });

  it("accepts an honest issued invoice and refuses one whose title, details, amount or reference changed", async () => {
    expect((await verifyInvoice(invoiceOf())).problems).toEqual([]);
    expect((await verifyInvoice({ ...invoiceOf(), title: "Other" })).problems.length).toBeGreaterThan(0);
    expect((await verifyInvoice({ ...invoiceOf(), details: null })).problems.length).toBeGreaterThan(0);
    expect((await verifyInvoice({ ...invoiceOf(), amountAtoms: "1" })).problems.length).toBeGreaterThan(0);
    expect((await verifyInvoice({ ...invoiceOf(), reference: "33".repeat(32) })).problems.length).toBeGreaterThan(0);
    expect((await verifyInvoice({ ...invoiceOf(), descriptorHash: "44".repeat(32) })).problems.length).toBeGreaterThan(0);
  });

  it("accepts a draft with nothing signed and refuses an issued invoice with no descriptor", async () => {
    expect((await verifyInvoice(draftInvoiceOf())).problems).toEqual([]);
    expect((await verifyInvoice({ ...invoiceOf(), descriptor: null })).problems.length).toBeGreaterThan(0);
  });
});

describe("what the issuer is about to sign", () => {
  const business = businessOf();
  it("accepts the payload the invoice and business agree on", async () => {
    const invoice = draftInvoiceOf();
    const { digest } = hashesOf(descriptorOf());
    expect((await verifySigningPayload({ descriptor: descriptorOf(), digest }, invoice, business)).problems).toEqual([]);
  });

  it("refuses a digest that is not the hash of the descriptor shown", async () => {
    const invoice = draftInvoiceOf();
    const check = await verifySigningPayload({ descriptor: descriptorOf(), digest: "55".repeat(32) }, invoice, business);
    expect(check.problems).toContain("The digest to sign is not the hash of the invoice shown.");
  });

  it("refuses a signed descriptor that sends money to another address than the business set", async () => {
    const invoice = draftInvoiceOf();
    const d = descriptorOf({ recipient: { kind: "CLASSIC_G", address: OTHER_G, bindingVersion: 1 } });
    const check = await verifySigningPayload({ descriptor: d, digest: sha(encodeDescriptor(d)) }, invoice, business);
    expect(check.problems).toContain("The receiving address is not the one this business set.");
  });

  it("refuses a business with no receiving address", async () => {
    const check = await verifySigningPayload({ descriptor: descriptorOf(), digest: sha(encodeDescriptor(descriptorOf())) }, draftInvoiceOf(), businessOf({ receiving: null }));
    expect(check.problems).toContain("This business has no receiving address to be paid at.");
  });

  it.each([
    ["amount", { amountAtoms: "1" }],
    ["expiry", { expiresAt: "2027-01-01T00:00:00.000Z" }],
    ["business", { businessId: OTHER_USER }],
    ["business name", { businessName: "Someone Else" }],
    ["network", { networkId: "00".repeat(32) }],
    ["terms", { salt: "cd".repeat(32) }],
  ] as [string, Partial<InvoiceDescriptor>][])("refuses a payload whose %s is not the draft invoice's", async (_name, change) => {
    const d = descriptorOf(change);
    const draft = draftInvoiceOf(descriptorOf(), _name === "expiry" ? { expiresAt: descriptorOf().expiresAt } : {});
    const check = await verifySigningPayload({ descriptor: d, digest: sha(encodeDescriptor(d)) }, draft, business);
    expect(check.problems.length).toBeGreaterThan(0);
  });
});

describe("an issued payment's receipt", () => {
  it("is settling only when it settles, matches the signed facts and carries a transaction", async () => {
    const d = descriptorOf();
    const invoice = invoiceOf(d, { status: "PAID", payments: [paymentRowOf(d)] });
    expect(settlingPayment(invoice)?.id).toBe(PAYMENT);
    expect(invoiceVerdict(invoice, await verifyInvoice(invoice)).label).toBe("Paid");
    for (const over of [{ settles: false }, { amountAtoms: "1" }, { assetId: "stellar:other" }, { toAddress: OTHER_G }, { txHash: null }, { ledger: 0 }, { exception: "UNDER" as const }]) {
      const bad = invoiceOf(d, { status: "PAID", payments: [paymentRowOf(d, over)] });
      expect(settlingPayment(bad)).toBeNull();
      expect(invoiceVerdict(bad, await verifyInvoice(bad)).label).not.toBe("Paid");
    }
  });

  it("counts a late or unbound exact payment as paying only when the business accepted it", async () => {
    const d = descriptorOf();
    for (const exception of ["LATE", "UNBOUND"] as const) {
      const accepted = invoiceOf(d, { status: "PAID", payments: [paymentRowOf(d, { exception, resolution: "ACCEPTED" })] });
      expect(settlingPayment(accepted)?.id).toBe(PAYMENT);
      expect(invoiceVerdict(accepted, await verifyInvoice(accepted)).label).toBe("Paid");
      expect(verifyPayment(paymentRowOf(d, { exception, resolution: "ACCEPTED" }), accepted)).toEqual([]);
      const waiting = invoiceOf(d, { status: "ISSUED", payments: [paymentRowOf(d, { settles: false, exception })] });
      expect(settlingPayment(waiting)).toBeNull();
      expect(verifyPayment(paymentRowOf(d, { exception }), waiting).length).toBeGreaterThan(0);
    }
    const wrong = invoiceOf(d, { status: "PAID", payments: [paymentRowOf(d, { exception: "UNDER", resolution: "ACCEPTED" })] });
    expect(settlingPayment(wrong)).toBeNull();
    expect(verifyPayment(paymentRowOf(d, { exception: "UNDER", resolution: "ACCEPTED" }), wrong).length).toBeGreaterThan(0);
  });

  it("never reads Paid from the server's status alone or from an altered invoice", async () => {
    const d = descriptorOf();
    const unbacked = invoiceOf(d, { status: "PAID", payments: [] });
    expect(invoiceVerdict(unbacked, await verifyInvoice(unbacked)).label).toBe("Needs a look");
    const tampered = invoiceOf(d, { status: "PAID", payments: [paymentRowOf(d)], title: "Changed" });
    expect(invoiceVerdict(tampered, await verifyInvoice(tampered)).label).not.toBe("Paid");
    const issued = invoiceOf(d);
    expect(invoiceVerdict(issued, await verifyInvoice(issued)).label).toBe("Awaiting payment");
    const paying = invoiceOf(d, { status: "PAYMENT_PENDING" });
    expect(invoiceVerdict(paying, await verifyInvoice(paying)).label).toBe("Still checking");
  });
});

describe("the guest's transaction, decoded before any wallet sees it", () => {
  const validUntil = "2026-12-23T10:05:00.000Z";
  const honest = (over: Partial<InvoiceDescriptor> = {}, contract = false) => {
    const d = descriptorOf(contract ? { recipient: { kind: "CONTRACT_C", address: RECIPIENT_C, bindingVersion: 1 } } : over);
    return { d, checkout: checkoutOf(d), payment: guestPaymentOf(d, {}, validUntil) };
  };
  const check = async (made: ReturnType<typeof honest>, from = GUEST) => checkGuestPayment(made.payment, made.checkout, from, NOW_MS);

  it("passes an honest XLM payment to the classic address", async () => {
    const made = honest();
    const result = await check(made);
    expect(result.problems).toEqual([]);
    expect(result.details).toMatchObject({ source: GUEST, to: RECIPIENT_G, asset: "XLM", amountAtoms: ATOMS_12_5, memoHash: made.checkout.reference });
  });

  it("passes an honest USDC payment", async () => {
    const d = descriptorOf({ assetId: ASSET_IDS.USDC });
    const checkout = checkoutOf(d);
    const { reference } = hashesOf(d);
    const built = classicPayment({ reference, validUntil, to: RECIPIENT_G, assetId: d.assetId, atoms: d.amountAtoms });
    const result = await checkGuestPayment({ xdr: built.xdr, txHash: built.txHash, validUntil }, checkout, GUEST, NOW_MS);
    expect(result.problems).toEqual([]);
    expect(result.details?.asset).toBe("USDC");
  });

  it("passes an honest token transfer to the contract address, with Soroban data in the envelope", async () => {
    const made = honest({}, true);
    const result = await check(made);
    expect(result.problems).toEqual([]);
    expect(result.details).toMatchObject({ kind: "TRANSFER", to: RECIPIENT_C, asset: "XLM", amountAtoms: ATOMS_12_5 });
  });

  it("refuses a transaction whose hash is not the one the server named", async () => {
    const made = honest();
    const result = await checkGuestPayment({ ...made.payment, txHash: "00".repeat(32) }, made.checkout, GUEST, NOW_MS);
    expect(result.problems).toContain("The transaction is not the one whose hash was given.");
  });

  it("refuses a transaction paid by another account than the connected wallet", async () => {
    const made = honest();
    const result = await check(made, STRANGER);
    expect(result.problems).toContain("The transaction is paid by another account than your wallet's.");
  });

  it("refuses a changed amount even when the hash was recomputed for it", async () => {
    const made = honest();
    const { reference } = hashesOf(made.d);
    const built = classicPayment({ reference, validUntil, to: RECIPIENT_G, assetId: made.d.assetId, atoms: "1" });
    const result = await checkGuestPayment({ xdr: built.xdr, txHash: built.txHash, validUntil }, made.checkout, GUEST, NOW_MS);
    expect(result.problems).toContain("The payment is for another amount than the invoice's.");
  });

  it("refuses another recipient, another asset and another time limit", async () => {
    const made = honest();
    const { reference } = hashesOf(made.d);
    const variants = [
      [{ to: OTHER_G }, "The payment goes to another address than the invoice's."],
      [{ assetId: "USDC" }, "The payment moves another asset than the invoice's."],
      [{ validUntil: "2026-12-23T10:06:00.000Z" }, "The transaction's time limit differs from the one shown."],
    ] as const;
    for (const [change, said] of variants) {
      const opts = { reference, validUntil, to: RECIPIENT_G, assetId: made.d.assetId, atoms: made.d.amountAtoms, ...change };
      const built = classicPayment(opts);
      // The server still names the original validUntil: a transaction that outlives it must be refused.
      const result = await checkGuestPayment({ xdr: built.xdr, txHash: built.txHash, validUntil }, made.checkout, GUEST, NOW_MS);
      expect(result.problems).toContain(said);
    }
  });

  it("refuses a transaction with no memo or another memo", async () => {
    const made = honest();
    const { reference } = hashesOf(made.d);
    const wrong = classicPayment({ reference, validUntil, to: RECIPIENT_G, assetId: made.d.assetId, atoms: made.d.amountAtoms, memo: (await import("../../../packages/identity/test/sdk.ts")).Memo.hash("11".repeat(32)) });
    const result = await checkGuestPayment({ xdr: wrong.xdr, txHash: wrong.txHash, validUntil }, made.checkout, GUEST, NOW_MS);
    expect(result.problems).toContain("The transaction's memo is not this invoice's reference.");
  });

  it("refuses a transaction with two operations", async () => {
    const made = honest();
    const { reference } = hashesOf(made.d);
    const sdk = await import("../../../packages/identity/test/sdk.ts");
    const tx = new sdk.TransactionBuilder(new sdk.Account(GUEST, "1"), {
      fee: "100000", networkPassphrase: "Test SDF Network ; September 2015", timebounds: { minTime: 0, maxTime: Math.floor(Date.parse(validUntil) / 1000) },
    })
      .addOperation(sdk.Operation.payment({ destination: RECIPIENT_G, asset: sdk.Asset.native(), amount: "12.5" }))
      .addOperation(sdk.Operation.payment({ destination: RECIPIENT_G, asset: sdk.Asset.native(), amount: "0.1" }))
      .addMemo(sdk.Memo.hash(reference)).build();
    tx.sign(GUEST_KEY);
    const result = await checkGuestPayment({ xdr: tx.toXDR(), txHash: Buffer.from(tx.hash()).toString("hex"), validUntil }, made.checkout, GUEST, NOW_MS);
    expect(result.problems).toContain("The transaction must have exactly one operation.");
  });

  it("refuses an unsigned, expired or altered transaction before reading a wallet", async () => {
    const made = honest();
    const late = await checkGuestPayment(made.payment, made.checkout, GUEST, Date.parse("2026-12-23T10:06:00.000Z"));
    expect(late.problems).toContain("This payment request has expired. Ask for a new one.");
    const broken = await checkGuestPayment({ ...made.payment, xdr: `${made.payment.xdr}A` }, made.checkout, GUEST, NOW_MS);
    expect(broken.problems.length).toBeGreaterThan(0);
    expect(broken.details).toBeNull();
  });

  it("refuses a contract transfer to another contract, address or amount", async () => {
    const made = honest({}, true);
    const { reference } = hashesOf(made.d);
    const wrongContract = contractTransfer({ assetContract: USDC_CONTRACT, reference, validUntil, to: RECIPIENT_C, atoms: made.d.amountAtoms });
    expect((await checkGuestPayment({ xdr: wrongContract.xdr, txHash: wrongContract.txHash, validUntil }, made.checkout, GUEST, NOW_MS)).problems)
      .toContain("The contract called is not the invoice's asset.");
    const otherC = OTHER_RECIPIENT_C;
    const moved = contractTransfer({ reference, validUntil, to: otherC, atoms: made.d.amountAtoms });
    expect((await checkGuestPayment({ xdr: moved.xdr, txHash: moved.txHash, validUntil }, made.checkout, GUEST, NOW_MS)).problems)
      .toContain("The transfer goes to another address than the invoice's.");
    const wrongAmount = contractTransfer({ reference, validUntil, to: RECIPIENT_C, atoms: "1" });
    expect((await checkGuestPayment({ xdr: wrongAmount.xdr, txHash: wrongAmount.txHash, validUntil }, made.checkout, GUEST, NOW_MS)).problems)
      .toContain("The transfer is for another amount than the invoice's.");
  });

  it("refuses a classic payment against a contract-recipient invoice and a token transfer against a classic one", async () => {
    const classic = honest();
    const contractInvoice = checkoutOf(descriptorOf({ recipient: { kind: "CONTRACT_C", address: RECIPIENT_C, bindingVersion: 1 } }));
    const one = await checkGuestPayment(classic.payment, contractInvoice, GUEST, NOW_MS);
    expect(one.problems).toContain("The transaction is not a token transfer to the signed contract address.");
    expect(one.details).toBeNull();
    const contractMade = honest({}, true);
    const classicInvoice = checkoutOf(descriptorOf());
    const two = await checkGuestPayment(contractMade.payment, classicInvoice, GUEST, NOW_MS);
    expect(two.problems).toContain("The transaction is not a direct payment to the signed address.");
    expect(two.details).toBeNull();
  });

  it("refuses an envelope that is not a plain transaction (fee-bump or a raw payload)", async () => {
    const made = honest();
    const payment = { ...made.payment, xdr: Buffer.from([0, 0, 0, 5, 1, 2, 3]).toString("base64") };
    const result = await checkGuestPayment(payment, made.checkout, GUEST, NOW_MS);
    expect(result.details).toBeNull();
    expect(result.problems.join(" ")).toContain("XDR_ENVELOPE");
  });

  it("refuses a checkout that does not verify before looking at the transaction at all", async () => {
    const made = honest();
    const tampered = { ...made.checkout, amountAtoms: "1" };
    const result = await checkGuestPayment(made.payment, tampered, GUEST, NOW_MS);
    expect(result.details).toBeNull();
    expect(result.problems.length).toBeGreaterThan(0);
  });
});
const NOW_MS = Date.parse("2026-12-23T10:00:00.000Z");

describe("a guest's verified receipt", () => {
  const d = descriptorOf();
  const checkout = checkoutOf(d);
  const base = (over: Partial<GuestStatus> = {}): GuestStatus => ({
    status: "CONFIRMED", txHash: TX_HASH, sent: true,
    receipt: { assetId: d.assetId, amountAtoms: d.amountAtoms, fromAddress: GUEST, toAddress: d.recipient.address, txHash: TX_HASH, ledger: 99, paidAt: "2026-12-23T10:01:00.000Z", settles: true, exception: null },
    ...over,
  });

  it("is paid only from a confirmed ledger receipt matching the signed invoice", async () => {
    const ok = await verifyGuestStatus(base(), checkout, TX_HASH, GUEST);
    expect(ok.paid).toBe(true);
    expect(ok.receipt?.ledger).toBe(99);
  });

  it.each([
    ["still waiting", { status: "AWAITING_PAYMENT" as const }],
    ["failed", { status: "FAILED" as const }],
    ["expired", { status: "EXPIRED" as const }],
    ["confirmed with no receipt", { status: "CONFIRMED" as const, receipt: null }],
    ["receipt says it did not settle", { receipt: { ...base().receipt!, settles: false } }],
    ["receipt has an exception", { receipt: { ...base().receipt!, exception: "UNDER" as const } }],
    ["receipt is for another amount", { receipt: { ...base().receipt!, amountAtoms: "1" } }],
    ["receipt is in another asset", { receipt: { ...base().receipt!, assetId: "stellar:other" } }],
    ["receipt went elsewhere", { receipt: { ...base().receipt!, toAddress: OTHER_G } }],
    ["receipt came from elsewhere", { receipt: { ...base().receipt!, fromAddress: OTHER_G } }],
    ["status names another transaction", { txHash: "00".repeat(32) }],
    ["receipt names another transaction", { receipt: { ...base().receipt!, txHash: "00".repeat(32) } }],
    ["receipt has no ledger", { receipt: { ...base().receipt!, ledger: 0 } }],
  ] as [string, Partial<GuestStatus>][])("is not paid when %s", async (_name, over) => {
    const verdict = await verifyGuestStatus(base(over), checkout, TX_HASH, GUEST);
    expect(verdict.paid).toBe(false);
    expect(verdict.problems.length).toBeGreaterThan(0);
  });

  it("is not paid on a checkout whose signed details were altered", async () => {
    const verdict = await verifyGuestStatus(base(), { ...checkout, amountAtoms: "9" }, TX_HASH, GUEST);
    expect(verdict.paid).toBe(false);
  });
});

const INTENT = "aa".repeat(32);
function memberPayment(d: InvoiceDescriptor, over: Partial<PaymentDto> = {}): PaymentDto {
  return {
    id: INTENT, kind: "PAYMENT", activatesAccount: false, state: "CONFIRMED", reason: null,
    source: { type: "ACCOUNT", address: RECIPIENT_C }, payee: { type: "ADDRESS", address: d.recipient.address, personId: null, groupId: null, name: null },
    asset: assetCodeOf(d.assetId) ?? "XLM", amountAtoms: d.amountAtoms, feeMode: "XLM", maxFeeAtoms: "10000000",
    fee: { asset: "XLM", atoms: "100000" }, expiresAt: "2026-12-23T09:10:00.000Z", createdAt: "2026-12-23T09:00:00.000Z",
    txHash: TX_HASH, closed: true, next: [], ...over,
  };
}

describe("a member's payment against the invoice", () => {
  it("accepts a confirmed payment that matches the invoice and is the one started here", async () => {
    const d = descriptorOf();
    const checkout = checkoutOf(d, { status: "PAID", receipt: receiptOf(d) });
    const payment = memberPayment(d);
    expect((await memberPaid(checkout, payment, INTENT, RECIPIENT_C)).paid).toBe(true);
    // Paid by somebody else's transaction, or with no receipt, is not this payment's success.
    for (const receipt of [null, receiptOf(d, { txHash: "99".repeat(32) })]) {
      expect((await memberPaid(checkoutOf(d, { status: "PAID", receipt }), payment, INTENT, RECIPIENT_C)).paid).toBe(false);
    }
    const asked = memberAsked(checkout, "XLM", "10000000");
    expect(asked).toMatchObject({ asset: "XLM", atoms: d.amountAtoms, address: d.recipient.address, wallet: null });
  });

  it("does not accept a payment that is the wrong amount, asset, recipient, source, state or intent", async () => {
    const d = descriptorOf();
    const payment = memberPayment(d);
    const checkout = checkoutOf(d, { status: "PAID", receipt: receiptOf(d) });
    const cases: [string, PaymentDto, ReturnType<typeof checkoutOf>, string][] = [
      ["another row", payment, checkout, "66".repeat(32)],
      ["submitted only", { ...payment, state: "SUBMITTED" }, checkout, INTENT],
      ["wrong amount", { ...payment, amountAtoms: "1" }, checkout, INTENT],
      ["wrong asset", { ...payment, asset: "USDC" }, checkout, INTENT],
      ["wrong recipient", { ...payment, payee: { ...payment.payee, address: OTHER_G } }, checkout, INTENT],
      ["other source", { ...payment, source: { type: "ACCOUNT", address: OTHER_G } }, checkout, INTENT],
      ["no transaction", { ...payment, txHash: null }, checkout, INTENT],
      ["invoice not marked paid", payment, checkoutOf(d, { status: "ISSUED" }), INTENT],
      ["tampered checkout", payment, { ...checkout, amountAtoms: "1" }, INTENT],
    ];
    for (const [name, p, c, id] of cases) {
      const verdict = await memberPaid(c, p, id, RECIPIENT_C);
      expect(verdict.paid, name).toBe(false);
      expect(verdict.problems.length, name).toBeGreaterThan(0);
    }
  });

  it("hands the member's signing payload to the existing payment check against the invoice", async () => {
    const d = descriptorOf({ recipient: { kind: "CONTRACT_C", address: FRIEND, bindingVersion: 1 }, assetId: ASSET_IDS.USDC, amountAtoms: "50000000" });
    const made = world("pay", { intentId: memberIntentId(d) });
    const checkout = checkoutOf(d);
    const payment: PaymentDto = { ...made.payment, payee: { type: "ADDRESS", address: FRIEND, personId: null, groupId: null, name: null } };
    const asked = { kind: "PAYMENT" as const, asset: "USDC" as const, atoms: "50000000", feeMode: "USDC" as const, maxFeeAtoms: "10000000", wallet: null, address: FRIEND };
    const checked = await checkMemberInvoicePayment({ checkout, payment, payload: made.payload, asked, attempt: 1, account: MEMBER_CONTRACT, now: WORLD_NOW, host: "localhost" });
    expect(checked.passkey?.address).toBe(MEMBER_CONTRACT);
  });

  it("refuses before signing when the invoice, the payment or the entry disagrees with the others", async () => {
    const d = descriptorOf({ recipient: { kind: "CONTRACT_C", address: FRIEND, bindingVersion: 1 }, assetId: ASSET_IDS.USDC, amountAtoms: "50000000" });
    const made = world("pay", { intentId: memberIntentId(d) });
    const checkout = checkoutOf(d);
    const payment: PaymentDto = { ...made.payment, payee: { type: "ADDRESS", address: FRIEND, personId: null, groupId: null, name: null } };
    const asked = { kind: "PAYMENT" as const, asset: "USDC" as const, atoms: "50000000", feeMode: "USDC" as const, maxFeeAtoms: "10000000", wallet: null, address: FRIEND };
    const run = (over: Partial<Parameters<typeof checkMemberInvoicePayment>[0]> = {}) =>
      checkMemberInvoicePayment({ checkout, payment, payload: made.payload, asked, attempt: 1, account: MEMBER_CONTRACT, now: WORLD_NOW, host: "localhost", ...over });
    await expect(run()).resolves.toBeTruthy();
    // The invoice says another amount than the payment: the member's payment does not pay this invoice.
    await expect(run({ checkout: checkoutOf({ ...d, amountAtoms: "50000001" }) })).rejects.toBeInstanceOf(Mismatch);
    // The payment says another recipient.
    await expect(run({ payment: { ...payment, payee: { ...payment.payee, address: RECIPIENT_G } } })).rejects.toBeInstanceOf(Mismatch);
    // The payment says another asset or amount.
    await expect(run({ payment: { ...payment, asset: "XLM" } })).rejects.toBeInstanceOf(Mismatch);
    await expect(run({ payment: { ...payment, amountAtoms: "1" } })).rejects.toBeInstanceOf(Mismatch);
    // What this tab asked for differs from the invoice.
    await expect(run({ asked: { ...asked, address: OTHER_G } })).rejects.toBeInstanceOf(Mismatch);
    await expect(run({ asked: { ...asked, atoms: "1" } })).rejects.toBeInstanceOf(Mismatch);
    // The account the payload pays from is not the one on screen.
    await expect(run({ account: OTHER_G })).rejects.toBeInstanceOf(Mismatch);
    // The signed entry itself was built for another recipient (the payment check catches it, not a copy of it).
    const world2 = world("pay", { intentId: memberIntentId(d), root: (root) => ({ ...root, sub: root.sub.map((s) => ({ ...s, args: s.args.map((a, i) => i === 1 ? { type: "address" as const, value: PAYMENT_CONTRACT } : a) })) }) });
    await expect(run({ payload: world2.payload })).rejects.toBeInstanceOf(Mismatch);
    // Another attempt's number, or the ID of another invoice's payment: the entry carries an ID this invoice does not give.
    await expect(run({ attempt: 2 })).rejects.toThrow("not the one this invoice gives");
    const elsewhere = world("pay", { intentId: memberIntentId(descriptorOf({ ...d, number: 43 })) });
    const theirs: PaymentDto = { ...elsewhere.payment, payee: payment.payee };
    await expect(run({ payment: theirs, payload: elsewhere.payload })).rejects.toThrow("not the one this invoice gives");
    // The right ID on screen but another one inside what would be signed.
    await expect(run({ payload: { ...elsewhere.payload, paymentId: payment.id } })).rejects.toBeInstanceOf(Mismatch);
    // A tampered checkout never gets as far as the payment check.
    await expect(run({ checkout: { ...checkout, amountAtoms: "1" } })).rejects.toBeInstanceOf(Mismatch);
  });

});
const PAYMENT_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

describe("a guest's token transfer as a real network prepares it", () => {
  const d = descriptorOf({ recipient: { kind: "CONTRACT_C", address: RECIPIENT_C, bindingVersion: 1 } });
  const validUntil = "2026-12-23T10:05:00.000Z";
  const now = Date.parse("2026-12-23T10:00:00.000Z");
  const check = (over: Partial<Parameters<typeof contractTransfer>[0]> = {}) => {
    const built = contractTransfer({ reference: hashesOf(d).reference, validUntil, to: RECIPIENT_C, assetContract: d.assetId === ASSET_IDS.XLM ? XLM_CONTRACT : USDC_CONTRACT, atoms: d.amountAtoms, withData: true, ...over });
    return checkGuestPayment({ xdr: built.xdr, txHash: built.txHash, validUntil }, checkoutOf(d), GUEST, now);
  };

  it("is read with its footprint and its source-account authorization", async () => {
    expect((await check()).problems).toEqual([]);
    expect((await check({ auth: "none" })).problems).toEqual([]);
  });

  it("is refused when the authorization covers another call or more calls than the transfer", async () => {
    for (const auth of ["other-call", "nested"] as const) expect((await check({ auth })).problems.length, auth).toBeGreaterThan(0);
  });

  it("is refused when its network fee is out of all proportion", async () => {
    expect((await check({ fee: "900000000" })).problems.join(" ")).toContain("network fee");
  });
});

describe("issuing a draft as the server really returns it, with no times yet", () => {
  const draft = draftInvoiceOf();
  const sign = async (change: Partial<InvoiceDescriptor>) => {
    const d = descriptorOf(change);
    return (await verifySigningPayload({ descriptor: d, digest: sha(encodeDescriptor(d)) }, draft, businessOf())).problems;
  };
  it("is possible", async () => {
    expect([draft.expiresAt, draft.issuedAt]).toEqual([null, null]);
    expect(await sign({})).toEqual([]);
  });
  it("is refused for a lifetime no invoice may have", async () => {
    for (const expiresAt of ["2026-12-23T09:30:00.000Z", "2027-12-23T09:00:00.000Z"]) expect(await sign({ expiresAt }), expiresAt).not.toEqual([]);
  });
});

describe("one approval and one invoice", () => {
  it("will not take the same started payment for a second invoice", () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } });
    expect(bindIntent("aa".repeat(32), "11".repeat(32))).toBe(true);
    expect(bindIntent("aa".repeat(32), "11".repeat(32))).toBe(true);
    expect(bindIntent("aa".repeat(32), "22".repeat(32))).toBe(false);
    vi.unstubAllGlobals();
  });

  it("accepts the invoice's receiving address when it is named as a person", async () => {
    const d = descriptorOf({ recipient: { kind: "CONTRACT_C", address: FRIEND, bindingVersion: 1 }, assetId: ASSET_IDS.USDC, amountAtoms: "50000000" });
    const made = world("pay", { intentId: memberIntentId(d) });
    const payment: PaymentDto = { ...made.payment, payee: { type: "PERSON", address: FRIEND, personId: OTHER_USER, groupId: null, name: "Ada" } };
    const asked = { kind: "PAYMENT" as const, asset: "USDC" as const, atoms: "50000000", feeMode: "USDC" as const, maxFeeAtoms: "10000000", wallet: null, address: FRIEND };
    const run = (p: PaymentDto) => checkMemberInvoicePayment({ checkout: checkoutOf(d), payment: p, payload: made.payload, asked, attempt: 1, account: MEMBER_CONTRACT, now: WORLD_NOW, host: "localhost" });
    expect((await run(payment)).passkey).not.toBeNull();
    await expect(run({ ...payment, payee: { ...payment.payee, type: "GROUP" } })).rejects.toThrow("signed receiving address");
  });
});

describe("a checkout link in the address bar", () => {
  const scrub = (hash: string): string[] => {
    forgetCheckoutToken();
    const written: string[] = [];
    takeCheckoutToken({ hash, pathname: "/", search: "" }, { replaceState: (_s, _t, url) => { written.push(String(url)); } });
    return written;
  };
  it("is taken out even with something appended to it", () => {
    for (const hash of [`#/checkout/${"A".repeat(43)}?ref=mail`, `#checkout/${"A".repeat(43)}`, `#/checkout/${"A".repeat(43)}/`, "#/checkout/short"]) {
      expect(scrub(hash), hash).toEqual(["/#/checkout"]);
    }
    forgetCheckoutToken();
  });
});
