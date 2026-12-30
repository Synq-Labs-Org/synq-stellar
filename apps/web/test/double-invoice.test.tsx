// @vitest-environment jsdom
/**
 * LOCAL_UNIT. Regression tests proving one invoice cannot be paid twice from the same browser while an earlier
 * approval or signature could still be used — including after a server lie, a reload, or in a second tab.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentDto, PaymentSigningPayload } from "@sync-stellar/schemas";
import { CheckoutPage } from "../src/views/business/Checkout.tsx";
import { APPROVED_PREFIX, approvalStillUsable, forgetCheckoutToken, keepApproval, keptApproval } from "../src/lib/invoices.ts";
import { TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { setPaymentPins } from "../src/lib/pins.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { setWalletLoader, type WalletAdapter } from "../src/lib/walletAdapter.ts";
import { json, refusal } from "./helpers.ts";
import { nodeAt, nodeSilent } from "./ledger-fixture.ts";
import {
  GUEST, TX_HASH, checkoutOf, descriptorOf, guestPaymentOf, memberIntentId,
} from "./business-fixtures.ts";
import { FRIEND, MEMBER as MEMBER_CONTRACT, PINS, world } from "./payment-fixtures.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

type Call = { method: string; url: string; body: Record<string, unknown> | undefined };
type Answer = (call: Call) => Response | Promise<Response> | undefined;
function server(table: Record<string, Answer>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call: Call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : undefined };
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
const TOKEN = "A".repeat(43);
const SUBMIT = "POST /v1/checkout/guest/submit";
const answerFor = (c: ReturnType<typeof checkoutOf>, intentId = memberIntentId(c.descriptor), attempt = 1) =>
  ({ intentId, invoiceId: c.descriptor.invoiceId, number: c.number, reference: c.reference, attempt });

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

function memberWorld(expiresAt = new Date(Date.now() + 300_000).toISOString()) {
  const d = descriptorOf({ recipient: { kind: "CONTRACT_C", address: FRIEND, bindingVersion: 1 }, assetId: ASSET_IDS.USDC, amountAtoms: "50000000" });
  const made = world("pay", { intentId: memberIntentId(d) });
  const payment: PaymentDto = { ...made.payment, payee: { type: "ADDRESS", address: FRIEND, personId: null, groupId: null, name: null }, expiresAt };
  const payload: PaymentSigningPayload = { ...made.payload, expiresAt, signers: made.payload.signers.map((s) => ("expiresAt" in s ? { ...s, expiresAt } : s)) };
  return { d, payment, payload, account: MEMBER_CONTRACT };
}

const balances = (address: string) => ({ networkId: "ab".repeat(32), account: { address, deployed: true, balances: [{ asset: "USDC", atoms: "1000000000" }] }, wallets: [] });
const sentReceipt = (p: PaymentDto) => ({
  id: "66666666-1111-4111-8111-666666666666", direction: "SENT", personId: null, assetId: ASSET_IDS.USDC, amountAtoms: p.amountAtoms,
  ownAddress: p.source.address, toAddress: p.payee.address, fee: { assetId: ASSET_IDS.USDC, atoms: p.fee!.atoms },
  txHash: TX_HASH, ledger: 1000, confirmedAt: new Date().toISOString(), requestId: null, intentId: p.id,
});

beforeEach(() => { sessionStorage.clear(); localStorage.clear(); forgetCheckoutToken(); setPaymentPins(PINS); nodeAt(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); sessionStorage.clear(); localStorage.clear(); forgetCheckoutToken(); location.hash = ""; setPaymentPins(null); });

describe("one invoice cannot be paid twice while an earlier approval could still be used", () => {
  it("refuses a second member payment after the server claims FAILED while the node ledger has not passed expiresLedger, and allows it after", async () => {
    const w = memberWorld();
    const checkout = checkoutOf(w.d);
    let lie = false;
    const get = passkey();
    const calls = server({
      "POST /v1/checkout": () => json(checkout),
      "POST /v1/checkout/pay": () => json(answerFor(checkout, w.payment.id)),
      "GET /v1/me/balances": () => json(balances(w.account)),
      "GET /v1/receipts": () => json({ receipts: [sentReceipt(w.payment)] }),
      "GET /v1/payment-intents/[0-9a-f]+": () => json(lie ? { ...w.payment, state: "FAILED", closed: true, next: [] } : w.payment),
      "POST /v1/payment-intents/[0-9a-f]+/quote": () => json(w.payment),
      "POST /v1/payment-intents/[0-9a-f]+/signing-payload": () => json(w.payload),
      "POST /v1/payment-intents/[0-9a-f]+/authorizations": () => json({ ...w.payment, state: "SIGNED", next: ["SUBMIT"] }),
      "POST /v1/payment-intents/[0-9a-f]+/submit": () => json({ ...w.payment, state: "SUBMITTED", next: [] }),
    });
    atCheckout(true);
    await screen.findByRole("button", { name: /Pay 5 USDC from your account/ });
    await userEvent.click(screen.getByLabelText("USDC"));
    await click(/Pay 5 USDC from your account/);
    await screen.findByText("Covered by your signature");
    await click("Approve with passkey");
    await screen.findByText("Still checking");

    // The server claims the first payment is dead, while the node is still at the last usable ledger.
    nodeAt(w.payload.expiresLedger);
    lie = true;
    await click("Check again");
    await screen.findByText(/A new payment has to wait\./);
    expect(screen.queryByRole("button", { name: "Start a new payment" })).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);

    // Reloading (and a second tab, which only shares localStorage) stays blocked, and stores no signature or personal data.
    const storedKey = `${APPROVED_PREFIX}${checkout.descriptorHash}`;
    const raw = localStorage.getItem(storedKey);
    expect(raw).not.toBeNull();
    expect(Object.keys(JSON.parse(raw!) as object).sort()).toEqual(["intent", "ledger"]);
    expect(raw).not.toContain(w.account);
    expect(raw).not.toContain(FRIEND);
    expect(raw).not.toContain(TOKEN);
    expect(sessionStorage.getItem(storedKey)).toBeNull();

    cleanup();
    sessionStorage.clear(); // simulates a second tab with empty sessionStorage
    atCheckout(true);
    await screen.findByText(/A new payment has to wait\./);
    expect(screen.queryByRole("button", { name: /Pay 5 USDC from your account/ })).toBeNull();

    // If the node goes silent, it stays blocked and shows a plain message with Try again.
    nodeSilent();
    cleanup();
    atCheckout(true);
    await screen.findByText(/network could not be asked directly/);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Pay 5 USDC from your account/ })).toBeNull();

    // Once the node passes expiresLedger, a new payment is allowed.
    nodeAt(w.payload.expiresLedger + 1);
    await click("Try again");
    await screen.findByRole("button", { name: /Pay 5 USDC from your account/ });
    expect(localStorage.getItem(storedKey)).toBeNull();
    expect(calls.filter((c) => c.url.endsWith("/authorizations"))).toHaveLength(1);
  }, 30_000);

  it("locks an already-open second tab via storage event and blocks a guest wallet that already opened review", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.parse("2026-12-23T10:00:00.000Z");
    vi.setSystemTime(now);
    const validUntil = "2026-12-23T10:05:00.000Z";
    const d = descriptorOf();
    const checkout = checkoutOf(d);
    const payment = guestPaymentOf(d, {}, validUntil);
    const wallet = fakeWallet();
    setWalletLoader(async () => wallet);
    server({
      "POST /v1/checkout": () => json(checkout),
      "POST /v1/checkout/guest": () => json(payment),
      [SUBMIT]: () => json({ status: "AWAITING_PAYMENT", txHash: payment.txHash, sent: true, receipt: null }),
    });
    atCheckout();
    await userEvent.click(await screen.findByRole("button", { name: "Connect your testnet wallet" }));
    await userEvent.click(await screen.findByRole("button", { name: /Review paying/ }));
    await screen.findByRole("button", { name: "Sign in your wallet" });

    // Another tab records an approval/signature for this invoice while tab 2 is on the review screen.
    keepApproval(checkout.descriptorHash, { until: Date.parse(validUntil) });
    await act(async () => {
      dispatchEvent(new StorageEvent("storage", { key: `${APPROVED_PREFIX}${checkout.descriptorHash}`, newValue: localStorage.getItem(`${APPROVED_PREFIX}${checkout.descriptorHash}`) }));
    });
    await screen.findByText(/A new payment has to wait\./);
    expect(screen.queryByRole("button", { name: "Sign in your wallet" })).toBeNull();
    expect(wallet.signTransaction).not.toHaveBeenCalled();

    // Still blocked with 30s clock slack, then unblocked after.
    expect(await approvalStillUsable(checkout.descriptorHash)).toBe(true);
    vi.setSystemTime(Date.parse(validUntil) + 31_000);
    expect(await approvalStillUsable(checkout.descriptorHash)).toBe(false);
    expect(keptApproval(checkout.descriptorHash)).toBeNull();
  });

  it("ignores malformed localStorage entries instead of crashing", () => {
    const hash = "ab".repeat(32);
    localStorage.setItem(`${APPROVED_PREFIX}${hash}`, "{not-json");
    expect(keptApproval(hash)).toBeNull();
    localStorage.setItem(`${APPROVED_PREFIX}${hash}`, JSON.stringify({ ledger: -5, intent: "bad" }));
    expect(keptApproval(hash)).toBeNull();
  });
});
