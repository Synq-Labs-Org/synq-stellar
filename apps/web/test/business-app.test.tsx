// @vitest-environment jsdom
/**
 * LOCAL_UNIT. The business and checkout screens as the whole app reaches them, against a simulated server. Nothing here
 * is evidence of a live server or ledger.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INVOICE_ERRORS, type Role } from "@sync-stellar/invoices/wire";
import { App, parseRoute } from "../src/App.tsx";
import { forgetCheckoutToken, takeCheckoutToken } from "../src/lib/invoices.ts";
import { explain } from "../src/lib/messages.ts";
import { InvoiceView } from "../src/views/business/InvoicePage.tsx";
import { json, refusal } from "./helpers.ts";
import { BUSINESS, INVOICE, PAYMENT, businessOf, checkoutOf, descriptorOf, invoiceOf } from "./business-fixtures.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

const TOKEN = "A".repeat(43);
const OTHER_TOKEN = "B".repeat(43);
const USER = "44444444-4444-4444-8444-444444444444";
const session = { user: { id: USER, displayName: "Ada Example" }, expiresAt: "2030-01-01T00:00:00.000Z" };

function server(options: { signedIn: boolean; invoicing?: "ENABLED" | "DISABLED" }) {
  const calls: { path: string; body: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const path = `${init.method ?? "GET"} ${url.split("?")[0]}`;
    calls.push({ path: `${init.method ?? "GET"} ${url}`, body: String(init.body ?? "") });
    if (path === "GET /v1/auth/session") return options.signedIn ? json(session) : refusal("UNAUTHENTICATED", 401);
    if (path === "GET /v1/groups") return json({ groups: [] });
    if (path === "GET /v1/capabilities") return json({ capabilities: [{ capability: "invoices", status: options.invoicing ?? "ENABLED" }] });
    if (path === "POST /v1/checkout") return json(checkoutOf(descriptorOf(), {}));
    if (path === "GET /v1/businesses") return json({ businesses: [] });
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  return calls;
}

beforeEach(() => { sessionStorage.clear(); localStorage.clear(); forgetCheckoutToken(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); forgetCheckoutToken(); location.hash = ""; });

describe("the addresses", () => {
  it("reads each business, invoice and checkout address, and nothing malformed", () => {
    expect(parseRoute("#/business")).toEqual({ view: "businesses" });
    expect(parseRoute(`#/business/${BUSINESS}`)).toEqual({ view: "business", businessId: BUSINESS });
    expect(parseRoute(`#/business/${BUSINESS}/new`)).toEqual({ view: "new-invoice", businessId: BUSINESS });
    expect(parseRoute(`#/invoices/${INVOICE}`)).toEqual({ view: "invoice", invoiceId: INVOICE });
    expect(parseRoute(`#/invoices/${INVOICE}/receipts/${PAYMENT}`)).toEqual({ view: "invoice-receipt", invoiceId: INVOICE, paymentId: PAYMENT });
    expect(parseRoute("#/checkout")).toEqual({ view: "checkout" });
    for (const bad of ["#/business/x", `#/business/${BUSINESS}/new/x`, "#/invoices/x", `#/invoices/${INVOICE}/receipts/x`]) expect(parseRoute(bad)).toEqual({ view: "home" });
  });
});

describe("a checkout link opened by somebody with no account", () => {
  it("shows the checkout, not the sign-in page, and asks for no private route", async () => {
    location.hash = `#/checkout/${TOKEN}`;
    const calls = server({ signedIn: false });
    render(<App />);
    await screen.findByText(/What you are paying/);
    expect(location.hash).toBe("#/checkout");
    expect(document.title).not.toContain(TOKEN);
    expect(document.body.textContent).not.toContain(TOKEN);
    for (const call of calls) expect(call.path).not.toContain(TOKEN);
    expect(calls.map((c) => c.path.split("?")[0])).toEqual(["GET /v1/auth/session", "POST /v1/checkout"]);
    expect(screen.getByRole("link", { name: /Sign in to pay/ })).toBeTruthy();
  });

  it("reads a second link opened in the same tab, and drops the first", async () => {
    location.hash = `#/checkout/${TOKEN}`;
    const calls = server({ signedIn: false });
    render(<App />);
    await screen.findByText(/What you are paying/);
    await act(async () => { location.hash = `#/checkout/${OTHER_TOKEN}`; await new Promise((r) => setTimeout(r, 10)); });
    await waitFor(() => expect(calls.some((c) => c.body.includes(OTHER_TOKEN))).toBe(true));
    expect(location.hash).toBe("#/checkout");
    expect(takeCheckoutToken()).toBe(OTHER_TOKEN);
  });
});

describe("the Business link", () => {
  it("is offered where the server says invoicing is on", async () => {
    server({ signedIn: true });
    render(<App />);
    await userEvent.click(await screen.findByRole("button", { name: "You, your account" }));
    expect((await screen.findAllByRole("link", { name: "Business" })).length).toBeGreaterThan(0);
  });

  it("is not offered where invoicing is off", async () => {
    const calls = server({ signedIn: true, invoicing: "DISABLED" });
    render(<App />);
    await userEvent.click(await screen.findByRole("button", { name: "You, your account" }));
    await waitFor(() => expect(calls.some((c) => c.path === "GET /v1/capabilities")).toBe(true));
    expect(screen.queryByRole("link", { name: "Business" })).toBeNull();
  });

  it("holds its place until the server has said, so that nothing moves when it arrives", async () => {
    let answer: ((reply: Response) => void) | null = null;
    server({ signedIn: true });
    const rest = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) =>
      (url.startsWith("/v1/capabilities") ? new Promise<Response>((done) => { answer = done; }) : rest(url, init))));
    render(<App />);
    await screen.findByRole("button", { name: "You, your account" });
    expect(document.querySelector(".side-foot .held-place")!.textContent).toBe("Business");
    expect(screen.queryByRole("link", { name: "Business" })).toBeNull();
    // The page may ask a moment after it is drawn.
    await waitFor(() => expect(answer).not.toBeNull());
    answer!(json({ capabilities: [{ capability: "invoices", status: "ENABLED" }] }));
    await waitFor(() => expect(screen.getAllByRole("link", { name: "Business", hidden: true }).length).toBeGreaterThan(0));
    expect(document.querySelector(".held-place")).toBeNull();
  });

  it("is there at once on the next visit, from what the server said last", async () => {
    localStorage.setItem("sync.invoicing", "yes");
    server({ signedIn: true });
    const rest = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) =>
      (url.startsWith("/v1/capabilities") ? new Promise<Response>(() => {}) : rest(url, init))));
    render(<App />);
    await screen.findByRole("button", { name: "You, your account" });
    expect(document.querySelector(".side-foot a[href='#/business']")).toBeTruthy();
  });

  it("opens the businesses screen", async () => {
    location.hash = "#/business";
    server({ signedIn: true });
    render(<App />);
    await screen.findByRole("heading", { name: "Your businesses" });
  });
});

describe("refusals in words", () => {
  it("has its own text for every invoice code, and a fallback for one it does not know", () => {
    const fallback = explain("SOMETHING_NEW");
    expect(fallback).toBe("The request failed.");
    for (const code of INVOICE_ERRORS) expect(explain(code), code).not.toBe(fallback);
  });
});

describe("an invoice held by a payment", () => {
  const held = (roles: Role[]) => {
    const calls: string[] = [];
    const d = descriptorOf();
    const invoice = invoiceOf(d, { status: "PAYMENT_PENDING" });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const path = `${init.method ?? "GET"} ${url}`;
      calls.push(path);
      if (path === `GET /v1/invoices/${INVOICE}`) return json(invoice);
      if (path === `POST /v1/invoices/${INVOICE}/release-hold`) return refusal("INVOICE_PAYING", 409);
      return json(businessOf({ roles }));
    }));
    render(<InvoiceView id={INVOICE} />);
    return calls;
  };

  it("can be given back by a billing editor, and says so when the server keeps it", async () => {
    const calls = held(["BILLING"]);
    await userEvent.click(await screen.findByRole("button", { name: /Release the hold/ }));
    await userEvent.click(screen.getByRole("button", { name: "Release it" }));
    await screen.findByText(/already under way/);
    expect(calls).toContain(`POST /v1/invoices/${INVOICE}/release-hold`);
  });

  it("offers no release to a viewer", async () => {
    held(["VIEWER"]);
    await screen.findByText("Payments that paid it");
    expect(screen.queryByRole("button", { name: /Release the hold/ })).toBeNull();
  });
});
