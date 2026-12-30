// @vitest-environment jsdom
/**
 * LOCAL_UNIT. A simulated server answers the checkout and payment routes; the wallet and passkey are SIMULATED. No
 * extension, authenticator, RPC or network takes part, so nothing here is evidence of live checkout.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentDto, PaymentSigningPayload } from "@sync-stellar/schemas";
import { CheckoutPage, GuestCheckout } from "../src/views/business/Checkout.tsx";
import { PaymentView } from "../src/views/Payment.tsx";
import { bindIntent, forgetCheckoutToken, rememberSent, takeCheckoutToken } from "../src/lib/invoices.ts";
import { App } from "../src/App.tsx";
import { setPaymentPins } from "../src/lib/pins.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { setWalletLoader, WalletError, type WalletAdapter } from "../src/lib/walletAdapter.ts";
import { json, refusal } from "./helpers.ts";
import { nodeAt, nodeSilent } from "./ledger-fixture.ts";
import {
  DETAILS, GUEST, GUEST_KEY, OTHER_G, RECIPIENT_C, RECIPIENT_G, TITLE, TX_HASH, USDC_CONTRACT, XLM_CONTRACT,
  checkoutOf, memberIntentId, classicPayment, contractTransfer, descriptorOf, receiptOf, proofOf, OTHER_PASSKEY, guestPaymentOf, hashesOf, sha,
} from "./business-fixtures.ts";
import { FRIEND, MEMBER as MEMBER_CONTRACT, PINS, world } from "./payment-fixtures.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

type Call = { method: string; url: string; body: Record<string, unknown> | undefined; key: string | undefined };
type Answer = (call: Call) => Response | Promise<Response> | undefined;
function server(table: Record<string, Answer>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call: Call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : undefined, key: (init.headers as Record<string, string>)["idempotency-key"] };
    calls.push(call);
    const path = `${call.method} ${url.split("?")[0]}`;
    for (const [pattern, answer] of Object.entries(table)) {
      if (new RegExp(`^${pattern}$`).test(path)) {
        const made = await answer(call);
        if (made) return made;
      }
    }
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  return calls;
}
const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
const text = () => document.body.textContent ?? "";
const TOKEN = "A".repeat(43);
const SUBMIT = "POST /v1/checkout/guest/submit";
/** Whether a signed transaction went anywhere: to the service, or (never) straight to a node. */
const handedOver = (calls: Call[]): boolean => calls.some((c) => c.url === "/v1/checkout/guest/submit" || c.url.startsWith("https://"));
const taken = (txHash: string) => () => json({ status: "AWAITING_PAYMENT", txHash, sent: true, receipt: null });
const D = (extra: Record<string, Answer> = {}) => extra;
/** What the pay route answers for this checkout. */
const answerFor = (c: ReturnType<typeof checkoutOf>, intentId = memberIntentId(c.descriptor), attempt = 1) => ({ intentId, invoiceId: c.descriptor.invoiceId, number: c.number, reference: c.reference, attempt });

function atCheckout(member = false) {
  location.hash = `#/checkout/${TOKEN}`;
  return render(<CheckoutPage member={member} />);
}

function fakeWallet(over: Partial<WalletAdapter> = {}): WalletAdapter {
  return {
    name: "Simulated wallet",
    connect: async () => ({ address: GUEST, networkPassphrase: TESTNET_PASSPHRASE }),
    signMessage: async () => "c2ln",
    signTransaction: vi.fn(async (xdr: string) => xdr),
    signAuthEntry: async () => "",
    ...over,
  };
}

function passkey() {
  const bytes = new Uint8Array([1, 2, 3]).buffer;
  const get = vi.fn(async () => ({ rawId: bytes, response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes } }));
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", { value: { get }, configurable: true });
  return get;
}

const validUntil = "2026-12-23T10:05:00.000Z";

beforeEach(() => { sessionStorage.clear(); localStorage.clear(); forgetCheckoutToken(); setPaymentPins(PINS); nodeAt(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); localStorage.clear(); forgetCheckoutToken(); location.hash = ""; setPaymentPins(null); });

describe("the checkout token", () => {
  it("is read once from the fragment, removed from the address bar at once, and never put in storage, logs, title or request URLs", async () => {
    const checkout = checkoutOf();
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "info"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    document.title = "Sync";
    const calls = server({ "POST /v1/checkout": () => json(checkout) });
    atCheckout();
    expect(location.hash).toBe("#/checkout");
    expect(location.pathname + location.search).toBe("/");
    await screen.findByText(/What you are paying/);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/v1/checkout");
    expect(calls[0]!.body).toEqual({ checkoutToken: TOKEN });
    expect(calls[0]!.url).not.toContain(TOKEN);
    expect(document.title).toBe("Sync");
    expect(document.referrer).not.toContain(TOKEN);
    expect(JSON.stringify({ ...localStorage })).not.toContain(TOKEN);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(TOKEN);
    for (const spy of spies) expect(spy.mock.calls.flat().join(" ")).not.toContain(TOKEN);
    expect(text()).not.toContain(TOKEN);
  });

  it("shows nothing payable when there is no token, and does not call the server", async () => {
    const calls = server({ "POST /v1/checkout": () => json(checkoutOf()) });
    render(<CheckoutPage />);
    await screen.findByText(/not complete or has already been used/);
    expect(calls).toHaveLength(0);
  });
});

describe("a shared computer", () => {
  it("a checkout link held in memory is forgotten when the session signs out", async () => {
    location.hash = `#/checkout/${TOKEN}`;
    expect(takeCheckoutToken()).toBe(TOKEN);
    location.hash = "#/";
    server({
      "GET /v1/auth/session": () => json({ user: { id: "44444444-4444-4444-8444-444444444444", displayName: "Ada Example" }, expiresAt: new Date(Date.now() + 3.6e6).toISOString() }),
      "GET /v1/groups": () => json({ groups: [] }),
      "POST /v1/auth/logout": () => json({ ok: true }),
    });
    render(<App />);
    await userEvent.click(await screen.findByRole("button", { name: "You, your account" }));
    await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull());
    expect(takeCheckoutToken()).toBeNull();
  });
});

describe("what a guest sees", () => {
  it("frames a guest's checkout with the name, Testnet and a way to sign in, and no app navigation", async () => {
    server({ "POST /v1/checkout": () => json(checkoutOf(descriptorOf())) });
    location.hash = `#/checkout/${TOKEN}`;
    render(<GuestCheckout />);
    await screen.findByText(/What you are paying/);
    expect(text()).toContain("Testnet");
    expect(screen.getByRole("link", { name: "Sign in to pay with a Sync account" }).getAttribute("href")).toBe("#/");
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("shows only what a payer needs, marks the business unverified, and keeps text plain", async () => {
    const evil = "<b>Shop</b>\u200B";
    const d = descriptorOf({ businessName: "Ada Studio <b>Shop</b>" });
    const checkout = checkoutOf(d, { title: evil, details: "Pay <img src=x onerror=alert(1)>\nSecond line" });
    server({ "POST /v1/checkout": () => json(checkout) });
    atCheckout();
    await screen.findByText(/What you are paying/);
    expect(text()).toContain("Not verified");
    expect(text()).toContain("<b>Shop</b>");
    expect(text()).toContain("Pay <img src=x onerror=alert(1)>");
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector("b")).toBeNull();
    expect(document.body.innerHTML).not.toContain("\u200B");
    expect(text()).toContain(RECIPIENT_G);
    expect(text()).toContain("12.5 XLM");
    expect(text()).not.toContain("Owner");
    expect(text()).not.toContain("Members");
    expect(text()).not.toContain("Checkout links");
  });

  it("refuses to show a payable invoice when the server's details differ from the signed descriptor", async () => {
    const checkout = { ...checkoutOf(), amountAtoms: "1" };
    const calls = server({ "POST /v1/checkout": () => json(checkout) });
    atCheckout();
    await screen.findByText(/Do not pay this invoice from here/);
    expect(text()).toContain("The amount differs from what was signed.");
    expect(screen.queryByRole("button", { name: /Connect|Review paying|Sign/ })).toBeNull();
    expect(calls.filter((c) => c.url.includes("/guest"))).toHaveLength(0);
  });

  it.each([
    ["already paid", { status: "PAID" as const }, /already recorded as paid/],
    ["voided", { status: "VOID" as const }, /voided by the business/],
    ["expired", { status: "EXPIRED" as const }, /expired/],
  ])("never offers to pay a checkout that is %s, even if the server says so", async (_name, over, said) => {
    server({ "POST /v1/checkout": () => json(checkoutOf(descriptorOf(), over)) });
    atCheckout();
    await screen.findByText(said);
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Connect|Review paying|Sign|Pay/ })).toBeNull();
  });

  it("says a guest wallet cannot be used when the business restricted the invoice to Sync accounts", async () => {
    server({ "POST /v1/checkout": () => json(checkoutOf(descriptorOf(), { guestCheckout: false })) });
    atCheckout();
    await screen.findByText(/Sign in to pay/);
    expect(screen.queryByRole("button", { name: /Connect your testnet wallet/ })).toBeNull();
  });
});

describe("a guest paying from their own wallet", () => {
  const setup = (extra: Record<string, Answer> = {}, checkoutOver: Partial<ReturnType<typeof checkoutOf>> = {}) => {
    const d = descriptorOf();
    const checkout = checkoutOf(d, checkoutOver);
    const payment = guestPaymentOf(d, {}, validUntil);
    return { d, checkout, payment, calls: server({ "POST /v1/checkout": () => json(checkout), "POST /v1/checkout/guest": () => json(payment), ...extra }) };
  };
  const connect = async () => {
    await userEvent.click(await screen.findByRole("button", { name: "Connect your testnet wallet" }));
    await screen.findByRole("button", { name: /Review paying/ });
  };
  const pinClock = () => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.parse("2026-12-23T10:00:00.000Z")); };

  it("decodes and shows the exact transaction before the wallet signs, then says still checking with no second pay button, then Paid only from a verified receipt", async () => {
    pinClock();
    try {
      let confirmed = false;
      const d = descriptorOf();
      const checkout = checkoutOf(d);
      const payment = guestPaymentOf(d, {}, validUntil);
      const sign = vi.fn(async (xdr: string) => xdr);
      const wallet = fakeWallet({ signTransaction: sign });
      setWalletLoader(async () => wallet);
      const calls = server({
        "POST /v1/checkout": () => json(checkout),
        "POST /v1/checkout/guest": () => json(payment),
        "POST /v1/checkout/guest/status": () => json(confirmed
          ? { status: "CONFIRMED", txHash: payment.txHash, sent: true, receipt: { assetId: d.assetId, amountAtoms: d.amountAtoms, fromAddress: GUEST, toAddress: RECIPIENT_G, txHash: payment.txHash, ledger: 4242, paidAt: "2026-12-23T10:02:00.000Z", settles: true, exception: null } }
          : { status: "AWAITING_PAYMENT", txHash: payment.txHash, sent: true, receipt: null }),
        [SUBMIT]: taken(payment.txHash),
      });
      atCheckout();
      await connect();
      await click(/Review paying/);
      await screen.findByText(/Check what your wallet will sign/);
      expect(text()).toContain("Decoded here from the transaction");
      expect(text()).toContain(RECIPIENT_G);
      expect(text()).toContain("12.5 XLM");
      expect(text()).toContain(payment.txHash);
      expect(sign).not.toHaveBeenCalled();
      await click("Sign in your wallet");
      await screen.findByText("Still checking");
      expect(sign).toHaveBeenCalledWith(payment.xdr, GUEST);
      const submitted = calls.filter((c) => c.url === "/v1/checkout/guest/submit");
      expect(submitted.map((c) => c.body)).toEqual([{ checkoutToken: TOKEN, attemptKey: calls.find((c) => c.url === "/v1/checkout/guest")!.body!.attemptKey, signedXdr: payment.xdr }]);
      // Nothing goes to a node from the browser.
      expect(calls.some((c) => c.url.startsWith("https://"))).toBe(false);
      // Uncertain or awaiting: never Paid, and no second pay or sign button.
      expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Pay|Sign|Review paying|Connect/i })).toBeNull();
      expect(text()).toContain("Do not pay again");
      confirmed = true;
      await click("Check again");
      await screen.findByText("Paid", { selector: ".status" });
      expect(text()).toContain("4242");
      expect(screen.getAllByRole("link", { name: /Transaction/ }).some((a) => a.getAttribute("href")!.includes(`/tx/${payment.txHash}`))).toBe(true);
      expect(screen.queryByRole("button", { name: /Pay|Sign|Review paying/i })).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ["another amount", (d: ReturnType<typeof descriptorOf>) => { const { reference } = hashesOf(d); return classicPayment({ reference, validUntil, to: RECIPIENT_G, assetId: d.assetId, atoms: "1" }); }, "The payment is for another amount than the invoice's."],
    ["another recipient", (d: ReturnType<typeof descriptorOf>) => { const { reference } = hashesOf(d); return classicPayment({ reference, validUntil, to: OTHER_G, assetId: d.assetId, atoms: d.amountAtoms }); }, "The payment goes to another address than the invoice's."],
    ["another asset", (d: ReturnType<typeof descriptorOf>) => { const { reference } = hashesOf(d); return classicPayment({ reference, validUntil, to: RECIPIENT_G, assetId: "USDC", atoms: d.amountAtoms }); }, "The payment moves another asset than the invoice's."],
    ["another memo", (d: ReturnType<typeof descriptorOf>) => classicPayment({ reference: "11".repeat(32), validUntil, to: RECIPIENT_G, assetId: d.assetId, atoms: d.amountAtoms }), "The transaction's memo is not this invoice's reference."],
  ] as [string, (d: ReturnType<typeof descriptorOf>) => { xdr: string; txHash: string }, string][])("refuses to show Sign when the server's transaction has %s", async (_name, build, said) => {
    pinClock();
    try {
      const d = descriptorOf();
      const payment = { ...build(d), validUntil };
      const wallet = fakeWallet();
      setWalletLoader(async () => wallet);
      const calls = server({ "POST /v1/checkout": () => json(checkoutOf(d)), "POST /v1/checkout/guest": () => json(payment) });
      atCheckout();
      await connect();
      await click(/Review paying/);
      await screen.findByText(/was not shown to your wallet/);
      expect(text()).toContain(said);
      expect(screen.queryByRole("button", { name: "Sign in your wallet" })).toBeNull();
      expect(wallet.signTransaction).not.toHaveBeenCalled();
      expect(handedOver(calls)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("refuses an expired transaction before the wallet opens", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.parse("2026-12-23T10:06:00.000Z"));
      const d = descriptorOf();
      const payment = guestPaymentOf(d, {}, validUntil);
      const wallet = fakeWallet();
      setWalletLoader(async () => wallet);
      server({ "POST /v1/checkout": () => json(checkoutOf(d)), "POST /v1/checkout/guest": () => json(payment) });
      atCheckout();
      await connect();
      await click(/Review paying/);
      await screen.findByText(/was not shown to your wallet/);
      expect(text()).toContain("expired");
      expect(screen.queryByRole("button", { name: "Sign in your wallet" })).toBeNull();
      expect(wallet.signTransaction).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("refuses to submit when the wallet returns a different transaction than the one checked", async () => {
    pinClock();
    try {
      const { d, calls } = setup();
      const { reference } = hashesOf(d);
      const evil = classicPayment({ reference, validUntil, to: OTHER_G, assetId: d.assetId, atoms: d.amountAtoms });
      setWalletLoader(async () => fakeWallet({ signTransaction: vi.fn(async () => evil.xdr) }));
      atCheckout();
      await connect();
      await click(/Review paying/);
      await screen.findByRole("button", { name: "Sign in your wallet" });
      await click("Sign in your wallet");
      await screen.findByText(/returned something other than the payment that was checked/);
      expect(text()).toContain("Nothing was submitted");
      expect(handedOver(calls)).toBe(false);
      expect(screen.queryByText("Still checking")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("says nothing was sent when the wallet refuses, and lets the payer try signing again", async () => {
    pinClock();
    try {
      const { calls } = setup();
      const wallet = fakeWallet({ signTransaction: vi.fn(async () => { throw new WalletError("REFUSED"); }) });
      setWalletLoader(async () => wallet);
      atCheckout();
      await connect();
      await click(/Review paying/);
      await screen.findByRole("button", { name: "Sign in your wallet" });
      await click("Sign in your wallet");
      await screen.findByText(/did not sign\. Nothing was sent/);
      expect(handedOver(calls)).toBe(false);
      expect(screen.getByRole("button", { name: "Sign in your wallet" })).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it("refuses a token transfer to another contract", async () => {
    pinClock();
    try {
      const d = descriptorOf({ recipient: { kind: "CONTRACT_C", address: RECIPIENT_C, bindingVersion: 1 } });
      const { reference } = hashesOf(d);
      const bad = contractTransfer({ assetContract: USDC_CONTRACT, reference, validUntil, to: RECIPIENT_C, atoms: d.amountAtoms, withData: true });
      const wallet = fakeWallet();
      setWalletLoader(async () => wallet);
      server({ "POST /v1/checkout": () => json(checkoutOf(d)), "POST /v1/checkout/guest": () => json({ ...bad, validUntil }) });
      atCheckout();
      await connect();
      await click(/Review paying/);
      await screen.findByText(/was not shown to your wallet/);
      expect(text()).toContain("The contract called is not the invoice's asset.");
      expect(screen.queryByRole("button", { name: "Sign in your wallet" })).toBeNull();
      expect(wallet.signTransaction).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("accepts an honest token transfer to the contract address and shows what it will sign", async () => {
    pinClock();
    try {
      const d = descriptorOf({ recipient: { kind: "CONTRACT_C", address: RECIPIENT_C, bindingVersion: 1 } });
      const payment = guestPaymentOf(d, {}, validUntil);
      setWalletLoader(async () => fakeWallet());
      server({ "POST /v1/checkout": () => json(checkoutOf(d)), "POST /v1/checkout/guest": () => json(payment) });
      atCheckout();
      await connect();
      await click(/Review paying/);
      await screen.findByText(/Check what your wallet will sign/);
      expect(text()).toContain(RECIPIENT_C);
      expect(text()).toContain("Token transfer to a contract address");
      expect(screen.getByRole("button", { name: "Sign in your wallet" })).toBeTruthy();
      void XLM_CONTRACT;
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ["a receipt that says it did not settle", { settles: false }, "does not pay this invoice"],
    ["a receipt with an exception", { settles: false, exception: "UNDER" as const }, "does not pay this invoice"],
    ["a receipt for another amount", { amountAtoms: "1" }, "does not pay this invoice"],
    ["a receipt for another recipient", { toAddress: OTHER_G }, "does not pay this invoice"],
    ["no receipt at all", null, "no ledger receipt"],
    ["a receipt for another transaction", { txHash: "00".repeat(32) }, "another transaction"],
  ] as [string, Record<string, unknown> | null, string][])("never says Paid after confirming on %s", async (_name, receiptOver, said) => {
    pinClock();
    try {
      const d = descriptorOf();
      const checkout = checkoutOf(d);
      const payment = guestPaymentOf(d, {}, validUntil);
      const receipt = receiptOver === null ? null : { assetId: d.assetId, amountAtoms: d.amountAtoms, fromAddress: GUEST, toAddress: RECIPIENT_G, txHash: payment.txHash, ledger: 77, paidAt: "2026-12-23T10:02:00.000Z", settles: true, exception: null, ...receiptOver };
      setWalletLoader(async () => fakeWallet());
      server({
        "POST /v1/checkout": () => json(checkout), "POST /v1/checkout/guest": () => json(payment),
        "POST /v1/checkout/guest/status": () => json({ status: "CONFIRMED", txHash: payment.txHash, sent: true, receipt }),
        [SUBMIT]: taken(payment.txHash),
      });
      atCheckout();
      await connect();
      await click(/Review paying/);
      await screen.findByRole("button", { name: "Sign in your wallet" });
      await click("Sign in your wallet");
      await screen.findByText(/This transaction is confirmed, but it does not pay this invoice/);
      expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
      expect(text()).toContain(said);
      expect(screen.queryByRole("button", { name: /Pay|Sign|Review paying/i })).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("says a failed transaction moved nothing, and only then allows a new payment", async () => {
    pinClock();
    try {
      const d = descriptorOf();
      const payment = guestPaymentOf(d, {}, validUntil);
      setWalletLoader(async () => fakeWallet());
      server({
        "POST /v1/checkout": () => json(checkoutOf(d)), "POST /v1/checkout/guest": () => json(payment),
        "POST /v1/checkout/guest/status": () => json({ status: "FAILED", txHash: payment.txHash, sent: true, receipt: null }),
        [SUBMIT]: taken(payment.txHash),
      });
      atCheckout();
      await connect();
      await click(/Review paying/);
      await screen.findByRole("button", { name: "Sign in your wallet" });
      await click("Sign in your wallet");
      await screen.findByText(/failed on the ledger\. Nothing moved/);
      expect(screen.queryByRole("button", { name: /Sign in your wallet/ })).toBeNull();
      // While the signed transaction could still land, a new payment is held back despite the server saying it failed.
      expect(screen.queryByRole("button", { name: "Start again" })).toBeNull();
      expect(text()).toContain("A new payment has to wait.");
      // Once the transaction's validity window plus clock slack has passed, a new payment is offered.
      vi.setSystemTime(Date.parse(validUntil) + 31_000);
      await waitFor(() => expect(screen.getByRole("button", { name: "Start again" })).toBeTruthy(), { timeout: 8000 });
      await click("Start again");
      await screen.findByRole("button", { name: /Review paying/ });
    } finally { vi.useRealTimers(); }
  }, 15_000);

  it("keeps an attempt key apart from the token and stores no token", async () => {
    pinClock();
    try {
      const { calls } = setup();
      setWalletLoader(async () => fakeWallet());
      atCheckout();
      await connect();
      await click(/Review paying/);
      await screen.findByRole("button", { name: "Sign in your wallet" });
      const guest = calls.find((c) => c.url === "/v1/checkout/guest")!;
      expect(guest.body!.checkoutToken).toBe(TOKEN);
      expect(guest.body!.from).toBe(GUEST);
      expect(String(guest.body!.attemptKey)).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(guest.body!.attemptKey).not.toBe(TOKEN);
      expect(JSON.stringify({ ...sessionStorage })).not.toContain(TOKEN);
      expect(JSON.stringify({ ...sessionStorage })).toContain("sync.invoice.guest.");
    } finally { vi.useRealTimers(); }
  });
});

describe("a signed-in member paying from their account", () => {
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  function memberWorld(change?: Parameters<typeof world>[1]) {
    const d = descriptorOf({ recipient: { kind: "CONTRACT_C", address: FRIEND, bindingVersion: 1 }, assetId: usdcId(), amountAtoms: "50000000" });
    const made = world("pay", { intentId: memberIntentId(d), ...change });
    const payment: PaymentDto = { ...made.payment, payee: { type: "ADDRESS", address: FRIEND, personId: null, groupId: null, name: null }, expiresAt };
    const payload: PaymentSigningPayload = { ...made.payload, expiresAt, signers: made.payload.signers.map((s) => ("expiresAt" in s ? { ...s, expiresAt } : s)) };
    return { d, payment, payload, account: MEMBER_CONTRACT };
  }
  const balances = (address: string) => ({ networkId: "ab".repeat(32), account: { address, deployed: true, balances: [{ asset: "USDC", atoms: "1000000000" }] }, wallets: [] });
  /** The server's record of the money that left the member's account. */
  const sentReceipt = (p: PaymentDto, over: object = {}) => ({
    id: "66666666-1111-4111-8111-666666666666", direction: "SENT", personId: null, assetId: usdcId(), amountAtoms: p.amountAtoms,
    ownAddress: p.source.address, toAddress: p.payee.address, fee: { assetId: usdcId(), atoms: p.fee!.atoms },
    txHash: TX_HASH, ledger: 1000, confirmedAt: new Date().toISOString(), requestId: null, intentId: p.id, ...over,
  });
  const baseRoutes = (w: ReturnType<typeof memberWorld>, checkout: ReturnType<typeof checkoutOf>, current: () => PaymentDto, extra: Record<string, Answer> = {}): Record<string, Answer> => ({
    "POST /v1/checkout": () => json(checkout),
    "POST /v1/checkout/pay": () => json(answerFor(checkout, w.payment.id)),
    "GET /v1/me/balances": () => json(balances(w.account)),
    "GET /v1/receipts": () => json({ receipts: [sentReceipt(w.payment)] }),
    "GET /v1/payment-intents/[0-9a-f]+": () => json(current()),
    "POST /v1/payment-intents/[0-9a-f]+/quote": () => json(current()),
    "POST /v1/payment-intents/[0-9a-f]+/signing-payload": () => json(w.payload),
    "POST /v1/payment-intents/[0-9a-f]+/authorizations": () => json({ ...current(), state: "SIGNED", next: ["SUBMIT"] }),
    "POST /v1/payment-intents/[0-9a-f]+/submit": () => json({ ...current(), state: "SUBMITTED", next: [] }),
    ...extra,
  });
  const startMember = async (fee: "XLM" | "USDC" = "USDC") => {
    await screen.findByRole("button", { name: /Pay 5 USDC from your account/ });
    await userEvent.click(screen.getByLabelText(fee));
    await click(/Pay 5 USDC from your account/);
  };

  it("checks the member's entry with the existing payment check, signs only the checked digest, never says Paid on submit, and says Paid only when both the payment and the invoice verify", async () => {
    const w = memberWorld();
    let live = checkoutOf(w.d);
    let current: PaymentDto = w.payment;
    const calls = server(baseRoutes(w, live, () => ({ ...current, expiresAt }), { "POST /v1/checkout": () => json(live) }));
    const get = passkey();
    atCheckout(true);
    await startMember();
    await screen.findByText("Covered by your signature");
    expect(text()).toContain(FRIEND);
    expect(text()).toContain("Not signed");
    expect(get).not.toHaveBeenCalled();
    const started = calls.find((c) => c.url === "/v1/checkout/pay")!;
    expect(started.body).toEqual({ checkoutToken: TOKEN, source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: "5000000" });
    await click("Approve with passkey");
    await screen.findByText("Still checking");
    expect(get).toHaveBeenCalledTimes(1);
    // No Paid right after submitting.
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Pay|Approve/i })).toBeNull();
    const auth = calls.find((c) => c.url.endsWith("/authorizations"))!;
    expect(auth.body).toEqual({ signatures: [{ address: MEMBER_CONTRACT, passkey: { credentialId: "AQID", clientDataJSON: "AQID", authenticatorData: "AQID", signature: "AQID" } }] });
    expect(calls.some((c) => c.url.endsWith("/submit"))).toBe(true);
    // Payment confirmed but the invoice does not read paid yet: still not Paid.
    current = { ...w.payment, state: "CONFIRMED", closed: true, txHash: TX_HASH, next: [] };
    await click("Check again");
    await waitFor(() => expect(calls.filter((c) => c.url === `/v1/payment-intents/${w.payment.id}`).length).toBeGreaterThan(1));
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    expect(text()).toContain("Still checking");
    // The invoice now reads PAID for this same verified payment.
    live = { ...live, status: "PAID", receipt: receiptOf(w.d) };
    await click("Check again");
    await screen.findByText("Paid", { selector: ".status" });
    expect(screen.getAllByRole("link", { name: /Transaction/ }).some((a) => a.getAttribute("href")!.includes(`/tx/${TX_HASH}`))).toBe(true);
    expect(screen.queryByRole("button", { name: /Pay|Approve/i })).toBeNull();
  });

  it("refuses to sign when the server's entry pays another address, and never opens the passkey", async () => {
    const made = world("pay", { intentId: memberIntentId(memberWorld().d), root: (root) => ({ ...root, sub: root.sub.map((s) => ({ ...s, args: s.args.map((a, i) => i === 1 ? { type: "address" as const, value: RECIPIENT_C } : a) })) }) });
    const base = memberWorld();
    const w = { ...base, payload: { ...made.payload, expiresAt, signers: made.payload.signers.map((s) => ("expiresAt" in s ? { ...s, expiresAt } : s)) } };
    const get = passkey();
    server(baseRoutes(w, checkoutOf(w.d), () => ({ ...w.payment, expiresAt })));
    atCheckout(true);
    await startMember();
    await screen.findByText(/Signing is blocked/);
    expect(text()).toContain("Nothing was signed or sent");
    expect(get).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
  });

  it("blocks signing when the invoice's live details change after the payment started", async () => {
    const w = memberWorld();
    const checkout = checkoutOf(w.d);
    let tamper = false;
    const get = passkey();
    const routes = baseRoutes(w, checkout, () => ({ ...w.payment, expiresAt }), { "POST /v1/checkout": () => json(tamper ? { ...checkout, amountAtoms: "1" } : checkout) });
    server(routes);
    atCheckout(true);
    await startMember();
    tamper = true;
    await screen.findByRole("button", { name: "Check again" });
    await click("Check again");
    await screen.findByText(/Do not pay this invoice from here/);
    expect(text()).toContain("The amount differs from what was signed.");
    expect(get).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
  });

  it("shows Needs a look, not Paid, when a confirmed payment disagrees with the signed invoice while the invoice reads paid", async () => {
    const w = memberWorld();
    let live = checkoutOf(w.d);
    let current = w.payment;
    server(baseRoutes(w, live, () => ({ ...current, expiresAt }), { "POST /v1/checkout": () => json(live) }));
    passkey();
    atCheckout(true);
    await startMember();
    await screen.findByText("Covered by your signature");
    await click("Approve with passkey");
    await screen.findByText("Still checking");
    live = { ...live, status: "PAID", receipt: receiptOf(w.d) };
    current = { ...w.payment, state: "CONFIRMED", closed: true, txHash: TX_HASH, amountAtoms: "1", next: [] };
    await click("Check again");
    await screen.findByText("Needs a look", { selector: ".status" });
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    expect(text()).toContain("It paid another amount than the invoice's.");
  });

  it.each([["no receipt of this payment has arrived", [] as object[], "Still checking"], ["the receipt differs from what was approved", [{ amountAtoms: "1" }], "Needs a look"]])(
    "does not say Paid while %s", async (_name, changes, label) => {
      const w = memberWorld();
      let live = checkoutOf(w.d);
      let current = w.payment;
      const calls = server(baseRoutes(w, live, () => ({ ...current, expiresAt }), {
        "POST /v1/checkout": () => json(live), "GET /v1/receipts": () => json({ receipts: changes.map((c) => sentReceipt(w.payment, c)) }),
      }));
      passkey();
      atCheckout(true);
      await startMember();
      await screen.findByText("Covered by your signature");
      await click("Approve with passkey");
      await screen.findByText("Still checking");
      live = { ...live, status: "PAID", receipt: receiptOf(w.d) };
      current = { ...w.payment, state: "CONFIRMED", closed: true, txHash: TX_HASH, next: [] };
      await click("Check again");
      await waitFor(() => expect(calls.some((c) => c.url.startsWith("/v1/receipts"))).toBe(true));
      await screen.findByText(label, { selector: ".status" });
      expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    });

  it("when the fee rises, shows the old and new fee and asks again, never starting or signing by itself", async () => {
    const w = memberWorld();
    const checkout = checkoutOf(w.d);
    const later = w.payload.expiresLedger + 25;
    const next = world("pay", {
      intentId: memberIntentId(w.d, 2),
      expiry: later,
      root: (root) => ({
        ...root,
        args: root.args.map((a) => (a.type === "struct" && "expires_ledger" in a.fields
          ? { ...a, fields: { ...a.fields, expires_ledger: { type: "u32" as const, value: later } } }
          : a)),
      }),
    });
    const nextPayload: PaymentSigningPayload = {
      ...next.payload,
      expiresLedger: later,
      ledger: w.payload.expiresLedger + 1,
      expiresAt,
      shown: { ...next.payload.shown, signed: { ...next.payload.shown.signed, expiresLedger: String(later) } },
      signers: next.payload.signers.map((x) => ("expiresAt" in x ? { ...x, expiresAt } : x)),
    };
    const second: PaymentDto = { ...next.payment, payee: w.payment.payee, expiresAt };
    let first: PaymentDto = { ...w.payment, expiresAt };
    let attempt = 1;
    const get = passkey();
    const calls = server(baseRoutes(w, checkout, () => (attempt === 1 ? first : second), {
      "POST /v1/checkout/pay": () => json(answerFor(checkout, attempt === 1 ? w.payment.id : second.id, attempt)),
      "POST /v1/payment-intents/[0-9a-f]+/signing-payload": () => json(attempt === 1 ? w.payload : nextPayload),
      "POST /v1/payment-intents/[0-9a-f]+/authorizations": () => {
        // The server records the lower price the first one was given.
        first = { ...first, fee: { asset: "USDC", atoms: "10000" }, state: "CANCELLED", reason: "FEE_ROSE:123456", closed: true, next: [] };
        return json({ error: { code: "PAYMENT_CHANGED", requestId: "r1", field: "FEE_ROSE" } }, 409);
      },
    }));
    atCheckout(true);
    await startMember();
    await screen.findByText("Covered by your signature");
    await click("Approve with passkey");
    // While the first signature's ledger has not passed on the node, a new attempt waits even after FEE_ROSE.
    await screen.findByText(/A new payment has to wait\./, {}, { timeout: 8000 });
    expect(screen.queryByRole("button", { name: "Get the new price" })).toBeNull();
    nodeAt(w.payload.expiresLedger + 1);
    await screen.findByRole("button", { name: "Get the new price" }, { timeout: 8000 });
    expect(text()).toContain("This payment was not sent.");
    expect(calls.filter((c) => c.url === "/v1/checkout/pay")).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(1);
    attempt = 2;
    await click("Get the new price");
    await screen.findByText("Covered by your signature", {}, { timeout: 8000 });
    expect(text()).toContain("Before: 0.001 USDC. Now: 0.0025 USDC.");
    expect(get).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Approve with passkey" })).toBeTruthy();
    expect(calls.filter((c) => c.url === "/v1/checkout/pay")).toHaveLength(2);
    expect(calls.some((c) => c.url.endsWith("/submit"))).toBe(false);

    // The Wallet's page of the one that ended goes back to this invoice, and offers no ordinary payment.
    attempt = 1;
    cleanup();
    location.hash = `#/wallet/payments/${w.payment.id}`;
    render(<PaymentView id={w.payment.id} />);
    const back = await screen.findByRole("link", { name: "Back to this invoice's checkout" }, { timeout: 8000 });
    expect(document.querySelector('a[href="#/wallet/send"]')).toBeNull();
    await userEvent.click(back);
    expect(location.hash).toBe("#/checkout");
    cleanup();
    render(<CheckoutPage member />);
    await screen.findByRole("button", { name: /Pay 5 USDC from your account/ });

    // With the link forgotten (a reload), it says to open it again, and still offers no ordinary payment.
    cleanup();
    forgetCheckoutToken();
    render(<PaymentView id={w.payment.id} />);
    await screen.findByText(/open the checkout link for this invoice again/, {}, { timeout: 8000 });
    expect(document.querySelector('a[href^="#/wallet/send"], a[href="#/checkout"]')).toBeNull();
  }, 40_000);

  it("after a hold lapses, offers a new attempt once the old one is over, under a new ID and a new key", async () => {
    const w = memberWorld();
    const checkout = checkoutOf(w.d);
    let old: PaymentDto = { ...w.payment, expiresAt };
    let attempt = 1;
    const next = world("pay", { intentId: memberIntentId(w.d, 2) });
    const calls = server(baseRoutes(w, checkout, () => (attempt === 1 ? old : { ...next.payment, payee: w.payment.payee, expiresAt }), {
      "POST /v1/checkout/pay": () => json(answerFor(checkout, attempt === 1 ? w.payment.id : next.payment.id, attempt)),
    }));
    const get = passkey();
    atCheckout(true);
    await startMember();
    await screen.findByText("Covered by your signature");
    old = { ...old, state: "EXPIRED", closed: false, next: [] };
    await screen.findByText("This payment ran out before it was approved.", {}, { timeout: 8000 });
    expect(screen.queryByRole("button", { name: "Start again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    old = { ...old, closed: true };
    await screen.findByRole("button", { name: "Start again" }, { timeout: 8000 });
    attempt = 2;
    await click("Start again");
    await click(/Pay 5 USDC from your account/);
    await screen.findByText(memberIntentId(w.d, 2));
    const started = calls.filter((c) => c.url === "/v1/checkout/pay");
    expect(started).toHaveLength(2);
    expect(started[1]!.key).not.toBe(started[0]!.key);
    expect(get).not.toHaveBeenCalled();
  }, 30_000);

  it("sends nothing when the member's passkey prompt is cancelled, and can still ask again", async () => {
    const w = memberWorld();
    const checkout = checkoutOf(w.d);
    const routes = baseRoutes(w, checkout, () => ({ ...w.payment, expiresAt }));
    const calls = server(routes);
    vi.stubGlobal("PublicKeyCredential", class {});
    Object.defineProperty(navigator, "credentials", { value: { get: vi.fn(async () => null) }, configurable: true });
    atCheckout(true);
    await startMember();
    await screen.findByText("Covered by your signature");
    await click("Approve with passkey");
    await screen.findByText(/cancelled or timed out\. Nothing was sent/);
    expect(calls.some((c) => c.url.endsWith("/authorizations"))).toBe(false);
    expect(calls.some((c) => c.url.endsWith("/submit"))).toBe(false);
    expect(screen.getByRole("button", { name: "Approve with passkey" })).toBeTruthy();
  });

  it("after a lost approval and a reload, the payment's own page asks for no second one", async () => {
    const w = memberWorld();
    const waiting = () => ({ ...w.payment, expiresAt, state: "AWAITING_SIGNATURE" as const });
    const routes = baseRoutes(w, checkoutOf(w.d), waiting, { "GET /v1/payment-intents": () => json({ payments: [waiting()] }) });
    routes["POST /v1/payment-intents/[0-9a-f]+/authorizations"] = () => { throw new TypeError("offline"); };
    server(routes);
    const get = passkey();
    atCheckout(true);
    await startMember();
    await screen.findByText("Covered by your signature");
    await click("Approve with passkey");
    await screen.findByText("Still checking");
    cleanup();
    render(<PaymentView id={w.payment.id} />);
    await screen.findByText("May still go through");
    expect(screen.queryByRole("button", { name: /Approve|Cancel/ })).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("does not start a second payment after an uncertain answer; only check status", async () => {
    const w = memberWorld();
    const checkout = checkoutOf(w.d);
    const routes = baseRoutes(w, checkout, () => ({ ...w.payment, expiresAt }));
    routes["POST /v1/payment-intents/[0-9a-f]+/authorizations"] = () => { throw new TypeError("offline"); };
    const calls = server(routes);
    passkey();
    atCheckout(true);
    await startMember();
    await screen.findByText("Covered by your signature");
    await click("Approve with passkey");
    await screen.findByText("Still checking");
    expect(text()).toContain("Do not pay again");
    expect(screen.queryByRole("button", { name: /Pay|Approve|Review paying/i })).toBeNull();
    await click("Check again");
    expect(calls.filter((c) => c.url === "/v1/checkout/pay")).toHaveLength(1);
  });

  it("sends the same approval again after a failure, without a second passkey prompt or a second payment", async () => {
    const w = memberWorld();
    let failing = true;
    let state: Partial<PaymentDto> = { state: "AWAITING_SIGNATURE", next: ["SIGN", "CANCEL"] };
    const routes = baseRoutes(w, checkoutOf(w.d), () => ({ ...w.payment, expiresAt, ...state }));
    routes["POST /v1/payment-intents/[0-9a-f]+/authorizations"] = () => {
      if (failing) throw new TypeError("offline");
      state = { state: "SIGNED", next: ["SUBMIT"] };
      return json({ ...w.payment, expiresAt, ...state });
    };
    const calls = server(routes);
    const get = passkey();
    atCheckout(true);
    await startMember();
    await screen.findByText("Covered by your signature");
    await click("Approve with passkey");
    await screen.findByRole("button", { name: "Send it again" });
    expect(calls.some((c) => c.url.endsWith("/submit"))).toBe(false);
    failing = false;
    await click("Send it again");
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith("/submit"))).toHaveLength(1));
    const sent = calls.filter((c) => c.url.endsWith("/authorizations"));
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
    expect(get).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c.url === "/v1/checkout/pay")).toHaveLength(1);
  });

  it("refuses when the member's account is unknown, and shows no pay button on a paid invoice", async () => {
    const w = memberWorld();
    const checkout = checkoutOf(w.d);
    server(baseRoutes(w, checkout, () => ({ ...w.payment, expiresAt }), { "GET /v1/me/balances": () => json({ networkId: "ab".repeat(32), account: null, wallets: [] }) }));
    atCheckout(true);
    await screen.findByText(/Your Sync account cannot be checked yet/);
    expect(screen.queryByRole("button", { name: /Pay 5 USDC/ })).toBeNull();
    cleanup();
    server(baseRoutes(w, { ...checkout, status: "PAID" }, () => ({ ...w.payment, expiresAt })));
    atCheckout(true);
    await screen.findByText(/already recorded as paid/);
    expect(screen.queryByRole("button", { name: /Pay|Approve/i })).toBeNull();
  });
});

function usdcId(): string {
  return "stellar:cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472:1:USDC-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5:CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA:7";
}
void DETAILS; void TITLE; void GUEST_KEY; void sha; void D;

describe("opening the same link again", () => {
  it("reads the invoice afresh", async () => {
    const checkout = checkoutOf();
    let status: "PAYMENT_PENDING" | "ISSUED" = "PAYMENT_PENDING";
    server({ "POST /v1/checkout": () => json({ ...checkout, status }) });
    atCheckout();
    await screen.findByText("Still checking");
    status = "ISSUED";
    location.hash = `#/checkout/${TOKEN}`;
    await screen.findByRole("button", { name: "Connect your testnet wallet" });
    expect(location.hash).toBe("#/checkout");
  });
});

describe("attacks on one approval and on what a reload forgets", () => {
  it("shows nothing to approve and no success when the server hands a second invoice the first one's payment", async () => {
    const first = checkoutOf();
    const second = checkoutOf(descriptorOf({ number: 43 }));
    bindIntent(memberIntentId(second.descriptor), first.descriptorHash);
    const calls = server({
      "POST /v1/checkout": () => json(second), "POST /v1/checkout/pay": () => json(answerFor(second)),
      "GET /v1/balances": () => json({ account: { address: MEMBER_CONTRACT }, balances: [] }),
    });
    const balances = world("pay");
    void balances;
    vi.spyOn(await import("../src/lib/api.ts"), "api").mockImplementation((async (name: string) => (name === "myBalances" ? { account: { address: MEMBER_CONTRACT } } : null)) as never);
    atCheckout(true);
    await click(await screen.findByRole("button", { name: /from your account/ }).then((b) => b.textContent!));
    await screen.findByText(/already started for another invoice/);
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(calls.filter((c) => c.url.includes("/v1/payments"))).toHaveLength(0);
  });

  it("follows up, and never re-sends, a guest payment this tab had already sent", async () => {
    const d = descriptorOf();
    const checkout = checkoutOf(d, { status: "PAYMENT_PENDING" });
    rememberSent(checkout.descriptorHash, { from: GUEST, txHash: TX_HASH });
    const calls = server({
      "POST /v1/checkout": () => json(checkout),
      "POST /v1/checkout/guest/status": () => json({ status: "AWAITING_PAYMENT", txHash: TX_HASH, sent: true, receipt: null }),
    });
    atCheckout();
    await screen.findByText("Still checking", { selector: ".status" });
    expect(screen.queryByRole("button", { name: /Pay|Sign|Review paying/i })).toBeNull();
    expect(calls.some((c) => c.url.startsWith("https://"))).toBe(false);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(TOKEN);
  });
});

describe("what a checkout says about who signed", () => {
  it("shows the key's fingerprint and claims nothing about who the business is", async () => {
    server({ "POST /v1/checkout": () => json(checkoutOf()) });
    atCheckout();
    await screen.findByText(/signed exactly these terms/);
    await waitFor(() => expect(text()).toMatch(/Signing key fingerprint[0-9a-f]{64}/));
    expect(text()).toContain("does not show the business is who it says it is");
    expect(text()).not.toMatch(/verified business|business verified|signed by Ada/i);
    expect(document.querySelector("details.exact")!.hasAttribute("open")).toBe(false);
  });

  it.each([
    ["by another key", (d: ReturnType<typeof descriptorOf>) => proofOf(d, OTHER_PASSKEY)],
    ["over other terms", () => proofOf(descriptorOf({ amountAtoms: "1" }))],
    ["on another site", (d: ReturnType<typeof descriptorOf>) => proofOf(d, undefined, { origin: "https://elsewhere.example" })],
  ] as const)("offers nothing to pay, and opens the details, when the signature was made %s", async (_name, make) => {
    const d = descriptorOf();
    server({ "POST /v1/checkout": () => json(checkoutOf(d, { issue: make(d) })) });
    atCheckout();
    await screen.findByText(/Do not pay this invoice from here/);
    expect(screen.queryByRole("button", { name: /Connect|Review paying|Sign|Pay/ })).toBeNull();
    expect(document.querySelector("details.exact")!.hasAttribute("open")).toBe(true);
  });
});

describe("a link that is already paid", () => {
  it("shows Paid from a receipt that matches the signed terms", async () => {
    const d = descriptorOf();
    server({ "POST /v1/checkout": () => json(checkoutOf(d, { status: "PAID", receipt: receiptOf(d) })) });
    atCheckout();
    await screen.findByText("Paid", { selector: ".status" });
    expect(text()).toContain("does not say who paid it");
    expect(screen.queryByRole("button", { name: /Connect|Review paying|Sign|Pay/ })).toBeNull();
  });

  it.each([
    ["another amount", { amountAtoms: "1" }], ["another asset", { assetId: "stellar:other" }], ["another address", { toAddress: OTHER_G }],
    ["no transaction", { txHash: null }], ["an underpayment", { exception: "UNDER" as const }],
  ])("does not show Paid from a receipt for %s", async (_name, over) => {
    const d = descriptorOf();
    server({ "POST /v1/checkout": () => json(checkoutOf(d, { status: "PAID", receipt: receiptOf(d, over) })) });
    atCheckout();
    await screen.findByText(/already recorded as paid/);
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
  });
});

describe("a member's payment that names another invoice", () => {
  it.each([["invoiceId", { invoiceId: "66666666-6666-4666-8666-666666666666" }], ["number", { number: 7 }], ["reference", { reference: "12".repeat(32) }]])(
    "is refused before anything is signed when the %s differs", async (_name, over) => {
      const checkout = checkoutOf();
      const calls = server({ "POST /v1/checkout": () => json(checkout), "POST /v1/checkout/pay": () => json({ ...answerFor(checkout, "ab".repeat(32)), ...over }) });
      vi.spyOn(await import("../src/lib/api.ts"), "api").mockImplementation((async (name: string) => (name === "myBalances" ? { account: { address: MEMBER_CONTRACT } } : null)) as never);
      atCheckout(true);
      await userEvent.click(await screen.findByRole("button", { name: /from your account/ }));
      await screen.findByText(/payment for another invoice/);
      expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
      expect(calls.filter((c) => c.url.startsWith("/v1/payment"))).toHaveLength(0);
    });
});

describe("a guest's signed payment the service did not take", () => {
  it("says so, offers only the same bytes again, and never a second payment", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-23T10:00:00.000Z"));
    try {
      const d = descriptorOf();
      const payment = guestPaymentOf(d, {}, validUntil);
      let tries = 0;
      setWalletLoader(async () => fakeWallet());
      const calls = server({
        "POST /v1/checkout": () => json(checkoutOf(d)), "POST /v1/checkout/guest": () => json(payment),
        [SUBMIT]: () => (++tries === 1 ? refusal("READ_UNAVAILABLE", 503) : json({ status: "AWAITING_PAYMENT", txHash: payment.txHash, sent: true, receipt: null })),
        "POST /v1/checkout/guest/status": () => json({ status: "AWAITING_PAYMENT", txHash: payment.txHash, sent: tries > 1, receipt: null }),
      });
      atCheckout();
      await userEvent.click(await screen.findByRole("button", { name: "Connect your testnet wallet" }));
      await userEvent.click(await screen.findByRole("button", { name: /Review paying/ }));
      await userEvent.click(await screen.findByRole("button", { name: "Sign in your wallet" }));
      await screen.findByText(/does not have your signed payment/);
      expect(screen.queryByRole("button", { name: /Pay|Sign|Review paying/i })).toBeNull();
      await click("Hand it over again");
      await waitFor(() => expect(screen.queryByRole("button", { name: "Hand it over again" })).toBeNull());
      expect(calls.filter((c) => c.url === "/v1/checkout/guest/submit").map((c) => c.body!.signedXdr)).toEqual([payment.xdr, payment.xdr]);
      expect(calls.filter((c) => c.url === "/v1/checkout/guest")).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
});

describe("checkout shows the whole recipient address and requires a node answer", () => {
  it("shows the full recipient address up front before opening exact details", async () => {
    const checkout = checkoutOf();
    server({ "POST /v1/checkout": () => json(checkout) });
    atCheckout();
    await screen.findByText(/What you are paying/);
    const exact = document.querySelector("details.exact");
    expect(exact?.hasAttribute("open")).toBe(false);
    const paidTo = screen.getAllByText("Paid to")[0]!.closest("div")!;
    expect(paidTo.textContent).toContain(checkout.descriptor.recipient.address);
    expect(paidTo.textContent).not.toContain(`${checkout.descriptor.recipient.address.slice(0, 4)}…`);
  });

  it("refuses to show Approve with passkey when the node gives no answer, and recovers on Try again", async () => {
    const d = descriptorOf({ recipient: { kind: "CONTRACT_C", address: FRIEND, bindingVersion: 1 }, assetId: ASSET_IDS.USDC, amountAtoms: "50000000" });
    const made = world("pay", { intentId: memberIntentId(d) });
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const payment: PaymentDto = { ...made.payment, payee: { type: "ADDRESS", address: FRIEND, personId: null, groupId: null, name: null }, expiresAt };
    const payload: PaymentSigningPayload = { ...made.payload, expiresAt, signers: made.payload.signers.map((s) => ("expiresAt" in s ? { ...s, expiresAt } : s)) };
    const checkout = checkoutOf(d);
    const get = passkey();
    nodeSilent();
    server({
      "POST /v1/checkout": () => json(checkout),
      "POST /v1/checkout/pay": () => json(answerFor(checkout, payment.id)),
      "GET /v1/me/balances": () => json({ networkId: "ab".repeat(32), account: { address: MEMBER_CONTRACT, deployed: true, balances: [{ asset: "USDC", atoms: "1000000000" }] }, wallets: [] }),
      [`GET /v1/payment-intents/${payment.id}`]: () => json(payment),
      [`POST /v1/payment-intents/${payment.id}/signing-payload`]: () => json(payload),
    });
    atCheckout(true);
    await screen.findByRole("button", { name: /Pay 5 USDC from your account/ });
    await userEvent.click(screen.getByLabelText("USDC"));
    await click(/Pay 5 USDC from your account/);
    await screen.findByText(/network could not be asked directly/);
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    expect(get).not.toHaveBeenCalled();
    nodeAt();
    await click("Try again");
    await screen.findByRole("button", { name: "Approve with passkey" });
  });
});
