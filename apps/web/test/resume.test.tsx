// @vitest-environment jsdom
/**
 * P27. LOCAL_UNIT: the server is a stub and the passkey is SIMULATED. What a page does when a link or a payment is
 * opened again: it reads, and it signs and sends nothing by itself.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { PaymentDto } from "@sync-stellar/schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, parseRoute } from "../src/App.tsx";
import { clearPaymentMemory, remember } from "../src/lib/asked.ts";
import { rememberSent } from "../src/lib/payments.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { setPaymentPins } from "../src/lib/pins.ts";
import { currentHash, forgetInvite } from "../src/lib/resume.ts";
import { PaymentView } from "../src/views/Payment.tsx";
import { json, refusal, TX } from "./helpers.ts";
import { FRIEND, MEMBER, PINS, world } from "./payment-fixtures.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

type Answer = () => Response | Promise<Response> | undefined;
function server(table: Record<string, Answer>): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const path = `${init.method ?? "GET"} ${url.split("?")[0]}`;
    calls.push(path);
    for (const [pattern, answer] of Object.entries(table)) if (new RegExp(`^${pattern}$`).test(path)) return (await answer()) ?? refusal("INTERNAL", 500);
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  return calls;
}
const changes = (calls: string[]) => calls.filter((c) => !c.startsWith("GET "));
function passkey() {
  const get = vi.fn(async () => null);
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", { value: { get }, configurable: true });
  return get;
}
function connection(online: boolean): void {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
  act(() => { window.dispatchEvent(new Event(online ? "online" : "offline")); });
}

beforeEach(() => { sessionStorage.clear(); setPaymentPins(PINS); });
afterEach(() => { cleanup(); clearPaymentMemory(); forgetInvite(); vi.unstubAllGlobals(); vi.restoreAllMocks(); history.replaceState(null, "", "/"); });

const TOKEN = "t".repeat(43);
const sender = { userId: "99999999-1111-4111-8111-999999999999", username: "asha", displayName: "Asha", photo: null, relation: "NONE", requestId: null, chatId: null };
const signedOut = { "GET /v1/auth/session": () => refusal("UNAUTHENTICATED", 401), "GET /v1/invite-links/[^/]+": () => json({ person: sender }) };

const receiptOf = (payment: PaymentDto) => ({
  id: "66666666-1111-4111-8111-666666666666", direction: "SENT", personId: null, assetId: ASSET_IDS[payment.asset], amountAtoms: payment.amountAtoms,
  ownAddress: payment.source.address, toAddress: payment.payee.address, fee: { assetId: ASSET_IDS[payment.fee!.asset], atoms: payment.fee!.atoms },
  txHash: TX, ledger: 1000, confirmedAt: new Date().toISOString(), requestId: null, intentId: payment.id,
});

describe("an invite link", () => {
  it("leaves the address bar at once, survives a reload, and sends nothing by itself", async () => {
    const calls = server(signedOut);
    location.hash = `#/invite/${TOKEN}`;
    const first = render(<App />);
    await screen.findByText(/You have an invite from/);
    expect(location.href).not.toContain(TOKEN);
    expect(location.hash).toBe("#/invite");
    expect(calls).toContain(`GET /v1/invite-links/${TOKEN}`);
    // A reload: the same tab's storage, a new page.
    first.unmount();
    render(<App />);
    await screen.findByText(/You have an invite from/);
    expect(changes(calls)).toEqual([]);
  });

  it("opened in a tab that already holds one, replaces it", async () => {
    const calls = server(signedOut);
    location.hash = `#/invite/${TOKEN}`;
    render(<App />);
    await screen.findByText(/You have an invite from/);
    const next = "n".repeat(43);
    act(() => { location.hash = `#/invite/${next}`; window.dispatchEvent(new HashChangeEvent("hashchange")); });
    await waitFor(() => expect(calls).toContain(`GET /v1/invite-links/${next}`));
    expect(location.hash).toBe("#/invite");
  });

  it("is forgotten on sign out, and another tab has none", () => {
    location.hash = `#/invite/${TOKEN}`;
    expect(currentHash()).toBe(`#/invite/${TOKEN}`);
    forgetInvite();
    expect(currentHash()).toBe("#/invite");
    expect(parseRoute(currentHash())).toEqual({ view: "home" });
  });
});

describe("a hostile address", () => {
  const HOSTILE = [
    "#//evil.example", "#/https://evil.example", "#/@evil.example", "#\\\\evil.example", "#/%2F%2Fevil.example",
    "#javascript:alert(1)", "#/data:text/html,x", `#/invite/javascript:alert(1)`, `#/invite/${"t".repeat(42)}`,
    `#/invite/${"t".repeat(44)}`, `#/invite/${"t".repeat(40)}%2F`, "#/wallet/payments/..%2F..%2Fevil",
    "#/wallet/payments/javascript:alert(1)", "#/g/..%5C..%5Cevil", "#/people/chat/https:%2F%2Fevil.example",
  ];
  it.each(HOSTILE)("%s goes to a page of the app that names nothing from it", (hash) => {
    expect(JSON.stringify(parseRoute(hash))).not.toMatch(/evil|javascript|data:|%/);
  });

  it("with a return address is not followed: the app takes none", async () => {
    const calls = server({ ...signedOut });
    const start = "/?redirect=https%3A%2F%2Fevil.example&returnTo=javascript%3Aalert(1)&next=%2F%2Fevil.example";
    history.replaceState(null, "", `${start}#/wallet?return=https://evil.example`);
    const origin = location.origin;
    render(<App />);
    await screen.findByRole("button", { name: "Sign in with passkey" });
    expect(location.origin).toBe(origin);
    expect([...document.querySelectorAll("a, form, iframe")].filter((e) => /evil|javascript:/.test(e.outerHTML))).toEqual([]);
    expect(calls.join()).not.toContain("evil");
  });
});

describe("a payment opened again", () => {
  function opened(over: Partial<PaymentDto>, mine: boolean, extra: Record<string, Answer> = {}) {
    const made = world();
    const payment = { ...made.payment, expiresAt: new Date(Date.now() + 100_000).toISOString(), ...over };
    if (mine) remember(payment.id, made.asked);
    const calls = server({
      "GET /v1/payment-intents/[0-9a-f]+": () => json(payment),
      "GET /v1/payment-intents": () => json({ payments: [payment] }),
      "GET /v1/me/balances": () => json({ networkId: "ab".repeat(32), account: { address: MEMBER, deployed: true, balances: [] }, wallets: [] }),
      "POST /v1/payment-intents/.*/signing-payload": () => json({ ...made.payload, expiresAt: payment.expiresAt }),
      "POST /v1/payment-intents/.*/submit": () => json({ ...payment, state: "SUBMITTED", next: [], txHash: TX }),
      ...extra,
    });
    return { payment, calls, get: passkey(), show: () => render(<PaymentView id={payment.id} />) };
  }
  const offAndOn = () => { connection(false); connection(true); };

  it("in a second tab or on a second device offers no approval and changes nothing", async () => {
    const flow = opened({}, false);
    flow.show();
    await screen.findByText(/started in another tab/);
    offAndOn();
    expect(screen.queryByRole("button", { name: /Approve|Send/ })).toBeNull();
    expect(changes(flow.calls)).toEqual([]);
    expect(flow.get).not.toHaveBeenCalled();
  });

  it("after a reload that lost the answer to an approval, neither asks again nor sends", async () => {
    const flow = opened({ state: "AWAITING_SIGNATURE" }, true);
    rememberSent({ id: flow.payment.id, to: FRIEND, liveUntil: flow.payment.expiresAt });
    flow.show();
    await screen.findByText("May still go through");
    offAndOn();
    expect(screen.queryByRole("button", { name: /Approve|Cancel/ })).toBeNull();
    expect(changes(flow.calls)).toEqual([]);
    expect(flow.get).not.toHaveBeenCalled();
  });

  it("approved but not sent, waits for a press: not offline, not on reconnect, and one request while one is under way", async () => {
    // The answer never comes: the second press finds the first still under way.
    const flow = opened({ state: "SIGNED", next: ["SUBMIT"] }, true, { "POST /v1/payment-intents/.*/submit": () => new Promise<Response>(() => {}) });
    flow.show();
    const send = await screen.findByRole("button", { name: "Send the approved payment" });
    connection(false);
    expect((send as HTMLButtonElement).disabled).toBe(true);
    connection(true);
    expect(changes(flow.calls)).toEqual([]);
    await userEvent.dblClick(send);
    await waitFor(() => expect(changes(flow.calls)).toHaveLength(1));
    expect(changes(flow.calls)[0]).toBe(`POST /v1/payment-intents/${flow.payment.id}/submit`);
    expect(flow.get).not.toHaveBeenCalled();
  });

  it("reloaded before approving, shows the same request again and prompts for nothing until asked", async () => {
    const flow = opened({}, true);
    const first = flow.show();
    await screen.findByRole("button", { name: "Approve with passkey" });
    first.unmount();
    flow.show();
    await screen.findByRole("button", { name: "Approve with passkey" });
    offAndOn();
    // Asking what is to be signed answers the same request each time; it is the only thing posted.
    expect(new Set(changes(flow.calls))).toEqual(new Set([`POST /v1/payment-intents/${flow.payment.id}/signing-payload`]));
    expect(flow.get).not.toHaveBeenCalled();
  });

  it("already confirmed, is a receipt", async () => {
    const flow = opened({ state: "CONFIRMED", closed: true, next: [], txHash: TX }, true, { "GET /v1/receipts": () => json({ receipts: [receiptOf(flow.payment)] }) });
    flow.show();
    await screen.findByText("Confirmed");
    offAndOn();
    expect(changes(flow.calls)).toEqual([]);
  });

  it("confirmed without a receipt, is not shown as paid", async () => {
    const flow = opened({ state: "CONFIRMED", closed: true, next: [], txHash: TX }, true, { "GET /v1/receipts": () => json({ receipts: [] }) });
    flow.show();
    await screen.findByText("Still checking");
    offAndOn();
    expect(screen.queryByText("Confirmed", { exact: true })).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Payment");
    expect(screen.queryByRole("button", { name: /pay|approve|send/i })).toBeNull();
    expect(changes(flow.calls)).toEqual([]);
  });
});
