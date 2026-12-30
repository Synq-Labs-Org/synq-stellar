// @vitest-environment jsdom
/**
 * LOCAL_UNIT. A simulated server answers the invoice routes; the passkey and wallet are SIMULATED. Nothing here is
 * evidence of a live server, authenticator or network.
 */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeDescriptor, termsText, type Role } from "@sync-stellar/invoices/wire";
import { businessReceivingStepTarget, businessRolesStepTarget } from "@sync-stellar/schemas";
import { BusinessView } from "../src/views/business/BusinessPage.tsx";
import { Businesses } from "../src/views/business/Businesses.tsx";
import { InvoiceView } from "../src/views/business/InvoicePage.tsx";
import { InvoiceReceipt } from "../src/views/business/InvoiceReceipt.tsx";
import { NewInvoice } from "../src/views/business/NewInvoice.tsx";
import { parseBusinessRoute } from "../src/views/business/routes.ts";
import { toBase64Url } from "../src/lib/signing.ts";
import { json, refusal, TX } from "./helpers.ts";
import {
  BUSINESS, DETAILS, INVOICE, MEMBER, OTHER_G, OTHER_USER, PAYMENT, RECIPIENT_G, RECIPIENT_C, REFUND_HASH, TITLE, businessOf,
  descriptorOf, draftInvoiceOf, invoiceOf, paymentRowOf, sha,
} from "./business-fixtures.ts";

// In a browser-like run bytes come from two realms, and the Stellar SDK accepts only one: use Node's for both.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

type Call = { method: string; url: string; body: Record<string, unknown> | undefined; key: string | undefined };
type Answer = (call: Call) => Response | Promise<Response> | undefined;
/** Answers by route; anything not given is a service this simulated server does not have. */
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
/** The button stays off until the digest has been recomputed here. */
const approveIssue = async () => {
  await waitFor(() => expect((screen.getByRole("button", { name: "Approve and issue with passkey" }) as HTMLButtonElement).disabled).toBe(false));
  await click("Approve and issue with passkey");
};
const text = () => document.body.textContent ?? "";

function passkey(answer: () => Promise<unknown> = async () => {
  const bytes = new Uint8Array([1, 2, 4]).buffer;
  return { rawId: bytes, response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes } };
}) {
  const get = vi.fn<(options: { publicKey: { challenge: Uint8Array } }) => Promise<unknown>>(() => answer());
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", { value: { get }, configurable: true });
  return get;
}

const PEOPLE = { contacts: [{ userId: OTHER_USER, username: "ravi", displayName: "Ravi Example", photo: null, relation: "CONTACT", requestId: null, chatId: null }], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "0" };
const PASSKEYS = { smartAccount: null, passkeys: [{ credentialId: "cGFzc2tleS1pZA", role: "OWNER", kind: "PLATFORM", active: true, publicKey: "cHVibGlj", ruleId: 1, removed: false, current: true, addable: false }], change: null };
const ACCOUNT_WITH_RECEIVING = { smartAccount: RECIPIENT_G, passkeys: PASSKEYS.passkeys, deployment: null };
const ACCOUNT_EMPTY = { smartAccount: null, passkeys: [], deployment: null };
const METHODS_PASSKEY = { email: null, wallets: [], passkeys: 1, confirmWith: ["PASSKEY"] };
const METHODS_EMAIL_ONLY = { email: { id: PAYMENT, masked: "a…@example.com", verifiedAt: "2026-12-23T09:00:00.000Z" }, wallets: [], passkeys: 0, confirmWith: ["EMAIL"] };
const METHODS_WALLET_ONLY = { email: null, wallets: [{ id: PAYMENT, address: OTHER_G, verifiedAt: "2026-12-23T09:00:00.000Z" }], passkeys: 0, confirmWith: ["WALLET"] };
const STEP_CHALLENGE = {
  challengeId: INVOICE,
  publicKey: { challenge: "AQID", rpId: "localhost", allowCredentials: [{ id: "cGFzc2tleS1pZA", type: "public-key" }] },
  expiresAt: "2030-01-01T00:00:00.000Z",
};

beforeEach(() => { sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); location.hash = ""; });

describe("routes", () => {
  it("reads business, invoice, receipt and checkout addresses and refuses anything else", () => {
    expect(parseBusinessRoute("business")).toEqual({ view: "businesses" });
    expect(parseBusinessRoute(`business/${BUSINESS}`)).toEqual({ view: "business", businessId: BUSINESS });
    expect(parseBusinessRoute(`business/${BUSINESS}/new`)).toEqual({ view: "new-invoice", businessId: BUSINESS });
    expect(parseBusinessRoute(`invoices/${INVOICE}`)).toEqual({ view: "invoice", invoiceId: INVOICE });
    expect(parseBusinessRoute(`invoices/${INVOICE}/receipts/${PAYMENT}`)).toEqual({ view: "invoice-receipt", invoiceId: INVOICE, paymentId: PAYMENT });
    expect(parseBusinessRoute("checkout/whatever")).toEqual({ view: "checkout" });
    expect(parseBusinessRoute("business/not-a-uuid")).toBeNull();
    expect(parseBusinessRoute("invoices/garbage/receipts/nope")).toBeNull();
  });
});

describe("businesses and roles", () => {
  it("lists a business marked not verified and creates one with a reused idempotency key after a lost answer", async () => {
    let lose = true;
    const made = businessOf({ name: "Second Studio" });
    const calls = server({
      "GET /v1/businesses": () => json({ businesses: [businessOf()] }),
      "POST /v1/businesses": () => { if (lose) { lose = false; throw new TypeError("offline"); } return json(made); },
    });
    render(<Businesses />);
    await screen.findByText(/Ada Studio/);
    expect(text()).toContain("Not verified");
    await userEvent.type(screen.getByLabelText("Business name"), "Second Studio");
    await click("Create business");
    await screen.findByText(/No response from the server/);
    await click("Create business");
    await waitFor(() => expect(calls.filter((c) => c.method === "POST" && c.url === "/v1/businesses")).toHaveLength(2));
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts[0]!.key).toBe(posts[1]!.key);
    expect(posts[1]!.body).toEqual({ name: "Second Studio" });
  });

  it("shows the full receiving address, marks the name unverified, and asks for passkey proof before setting it", async () => {
    let business = businessOf({ receiving: null, roles: ["OWNER", "WALLET"] });
    passkey();
    const calls = server({
      "GET /v1/businesses/[0-9a-f-]+": () => json(business),
      "GET /v1/businesses/[0-9a-f-]+/invoices": () => json({ invoices: [] }),
      "GET /v1/businesses/[0-9a-f-]+/audit": () => json({ entries: [{ action: "BUSINESS_CREATED", actorId: MEMBER, subjectId: MEMBER, detail: { roles: "OWNER" }, at: "2026-12-23T09:00:00.000Z" }] }),
      "GET /v1/me/login-methods": () => json(METHODS_PASSKEY),
      "GET /v1/account": () => json(ACCOUNT_WITH_RECEIVING),
      "POST /v1/auth/step-up/challenge": () => json(STEP_CHALLENGE),
      "POST /v1/auth/step-up/verify": () => json({ ok: true }),
      "POST /v1/businesses/[0-9a-f-]+/receiving": () => { business = businessOf({ receiving: { kind: "CLASSIC_G", address: RECIPIENT_G, bindingVersion: 1 }, roles: ["OWNER", "WALLET"] }); return json(business); },
      "GET /v1/people": () => json(PEOPLE),
    });
    render(<BusinessView id={BUSINESS} />);
    await screen.findByText(/No receiving address is set/);
    expect(screen.getAllByText("Not verified").length).toBeGreaterThan(0);
    await screen.findByText("Business created");
    await click("Use my verified receiving address");
    await screen.findByRole("heading", { name: "Confirm receiving address" });
    expect(text()).toContain(RECIPIENT_G);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/receiving"))).toBe(false);
    await click("Confirm with passkey");
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/receiving"))).toBe(true));
    expect(calls.find((c) => c.url === "/v1/auth/step-up/challenge")!.body).toEqual({
      step: { action: "BUSINESS_RECEIVING", target: businessReceivingStepTarget(BUSINESS, "CLASSIC_G", RECIPIENT_G) },
    });
    await screen.findByText(RECIPIENT_G);
  });

  it("asks for passkey proof bound to person and roles when changing roles, and shows a viewer no editors or actions", async () => {
    let business = businessOf({ members: [{ userId: MEMBER, roles: ["OWNER", "BILLING", "WALLET"] }] });
    passkey();
    const calls = server({
      "GET /v1/businesses/[0-9a-f-]+": () => json(business),
      "GET /v1/businesses/[0-9a-f-]+/invoices": () => json({ invoices: [] }),
      "GET /v1/businesses/[0-9a-f-]+/audit": () => json({ entries: [{ action: "ROLES_SET", actorId: MEMBER, subjectId: OTHER_USER, detail: { from: "", to: "VIEWER", proof: "PASSKEY" }, at: "2026-12-23T09:00:00.000Z" }] }),
      "GET /v1/people": () => json(PEOPLE),
      "GET /v1/me/login-methods": () => json(METHODS_PASSKEY),
      "GET /v1/account": () => json(ACCOUNT_WITH_RECEIVING),
      "POST /v1/auth/step-up/challenge": () => json(STEP_CHALLENGE),
      "POST /v1/auth/step-up/verify": () => json({ ok: true }),
      "POST /v1/businesses/[0-9a-f-]+/roles": (call) => {
        const body = call.body as { personId: string; roles: string[] };
        business = { ...business, members: [...business.members.filter((m) => m.userId !== body.personId), { userId: body.personId, roles: body.roles as never }] };
        return json(business);
      },
    });
    render(<BusinessView id={BUSINESS} />);
    await screen.findByText(/Give someone a role/);
    await userEvent.selectOptions(screen.getByLabelText("Contact"), OTHER_USER);
    const billingBoxes = screen.getAllByLabelText(/Billing editor: Create/);
    await userEvent.click(billingBoxes[billingBoxes.length - 1]!);
    await click("Give roles");
    await screen.findByRole("heading", { name: "Confirm role change" });
    expect(text()).toContain("Ravi Example");
    expect(text()).toContain("Billing editor, Viewer");
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/roles"))).toBe(false);
    await click("Confirm with passkey");
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/roles"))).toBe(true));
    expect(calls.find((c) => c.url === "/v1/auth/step-up/challenge")!.body).toEqual({
      step: { action: "BUSINESS_ROLES", target: businessRolesStepTarget(BUSINESS, OTHER_USER, ["BILLING", "VIEWER"]) },
    });
    expect(calls.find((c) => c.url.endsWith("/roles"))!.body).toEqual({ personId: OTHER_USER, roles: ["BILLING", "VIEWER"] });
    await screen.findByText(/Ravi Example/);
    // Each press is a change of its own: a key used again would answer the earlier result and change nothing.
    // The saved member moves down the server's list, so the box is found in that member's own row each time.
    const row = () => screen.getByRole("button", { name: `Save roles for ${MEMBER}` }) as HTMLButtonElement;
    const toggle = () => userEvent.click(within(row().parentElement!).getByLabelText(/Viewer: Read/));
    const posts = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/roles"));
    await toggle();
    await click(`Save roles for ${MEMBER}`);
    await screen.findByRole("heading", { name: "Confirm role change" });
    await click("Confirm with passkey");
    await waitFor(() => { expect(posts()).toHaveLength(2); expect(row().disabled).toBe(true); });
    await toggle();
    await click(`Save roles for ${MEMBER}`);
    await screen.findByRole("heading", { name: "Confirm role change" });
    await click("Confirm with passkey");
    await waitFor(() => expect(posts()).toHaveLength(3));
    const keys = calls.filter((c) => c.method === "POST" && c.url.endsWith("/roles")).map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
    cleanup();
    server({
      "GET /v1/businesses/[0-9a-f-]+": () => json(businessOf({ roles: ["VIEWER"], members: [] })),
      "GET /v1/businesses/[0-9a-f-]+/invoices": () => json({ invoices: [] }),
      "GET /v1/businesses/[0-9a-f-]+/audit": () => json({ entries: [] }),
      "GET /v1/me/login-methods": () => json(METHODS_PASSKEY),
      "GET /v1/account": () => json(ACCOUNT_WITH_RECEIVING),
    });
    render(<BusinessView id={BUSINESS} />);
    await screen.findByText(/No invoices yet/);
    expect(screen.queryByText("Members and roles")).toBeNull();
    expect(screen.queryByRole("button", { name: /Use my verified/ })).toBeNull();
    expect(screen.queryByRole("link", { name: "New invoice" })).toBeNull();
  });

  it("tells an email-only member to add a passkey in Security and never offers email proof", async () => {
    const business = businessOf({ members: [{ userId: MEMBER, roles: ["OWNER", "BILLING", "WALLET"] }] });
    const calls = server({
      "GET /v1/businesses/[0-9a-f-]+": () => json(business),
      "GET /v1/businesses/[0-9a-f-]+/invoices": () => json({ invoices: [] }),
      "GET /v1/businesses/[0-9a-f-]+/audit": () => json({ entries: [] }),
      "GET /v1/people": () => json(PEOPLE),
      "GET /v1/me/login-methods": () => json(METHODS_EMAIL_ONLY),
      "GET /v1/account": () => json(ACCOUNT_EMPTY),
    });
    render(<BusinessView id={BUSINESS} />);
    await screen.findByText(/Add a passkey in/);
    expect(screen.getByRole("link", { name: "Security" }).getAttribute("href")).toBe("#/security");
    await userEvent.selectOptions(screen.getByLabelText("Contact"), OTHER_USER);
    await click("Give roles");
    expect(text()).not.toContain("Send a code to your email");
    expect(calls.some((c) => c.url === "/v1/auth/email/start")).toBe(false);
    expect(calls.some((c) => c.url.endsWith("/roles"))).toBe(false);
  });

  it("offers wallet confirmation when the member has no passkey and only a wallet", async () => {
    const business = businessOf({ members: [{ userId: MEMBER, roles: ["OWNER", "BILLING", "WALLET"] }] });
    server({
      "GET /v1/businesses/[0-9a-f-]+": () => json(business),
      "GET /v1/businesses/[0-9a-f-]+/invoices": () => json({ invoices: [] }),
      "GET /v1/businesses/[0-9a-f-]+/audit": () => json({ entries: [] }),
      "GET /v1/people": () => json(PEOPLE),
      "GET /v1/me/login-methods": () => json(METHODS_WALLET_ONLY),
      "GET /v1/account": () => json(ACCOUNT_EMPTY),
    });
    render(<BusinessView id={BUSINESS} />);
    await screen.findByText(/Give someone a role/);
    await userEvent.selectOptions(screen.getByLabelText("Contact"), OTHER_USER);
    await click("Give roles");
    await screen.findByRole("heading", { name: "Confirm role change" });
    expect(text()).toContain("Ravi Example");
    expect(text()).toContain("Connect Varial (Freighter)");
    expect(text()).not.toContain("Confirm with passkey");
    expect(text()).not.toContain("Send a code to your email");
  });

  it("keeps another person's text as plain text and strips direction overrides", async () => {
    const evil = `<script>alert(1)</script>\u202Eevil`;
    server({
      "GET /v1/businesses/[0-9a-f-]+": () => json(businessOf({ name: evil, roles: ["VIEWER"] })),
      "GET /v1/businesses/[0-9a-f-]+/invoices": () => json({ invoices: [invoiceOf(descriptorOf(), { title: evil, details: `line one\n${evil}` })] }),
      "GET /v1/businesses/[0-9a-f-]+/audit": () => json({ entries: [] }),
    });
    render(<BusinessView id={BUSINESS} />);
    await screen.findAllByText("<script>alert(1)</script>evil");
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    expect(document.body.innerHTML).not.toContain("\u202E");
    expect(text()).toContain("<script>alert(1)</script>evil");
  });
});

describe("creating and issuing an invoice", () => {
  const draft = draftInvoiceOf(descriptorOf(), { title: TITLE, details: DETAILS });
  const payloadFor = (over: Partial<ReturnType<typeof descriptorOf>> = {}) => {
    const d = descriptorOf(over);
    return { descriptor: d, digest: sha(encodeDescriptor(d)) };
  };
  const routes = (payload: ReturnType<typeof payloadFor>, issued?: unknown): Record<string, Answer> => ({
    "GET /v1/businesses/[0-9a-f-]+": () => json(businessOf()),
    "POST /v1/businesses/[0-9a-f-]+/invoices": () => json(draft),
    "POST /v1/invoices/[0-9a-f-]+/signing-payload": () => json(payload),
    "GET /v1/account/passkeys": () => json(PASSKEYS),
    "POST /v1/invoices/[0-9a-f-]+/issue": () => json(issued ?? invoiceOf(payload.descriptor, { status: "ISSUED" })),
  });

  const fill = async () => {
    await screen.findByRole("button", { name: /Create and preview/ });
    await userEvent.type(screen.getByLabelText("Title"), TITLE);
    await userEvent.type(screen.getByLabelText("Description"), DETAILS);
    await userEvent.type(screen.getByLabelText("Amount"), "12.5");
  };

  it("validates the form before creating anything", async () => {
    const calls = server(routes(payloadFor()));
    render(<NewInvoice businessId={BUSINESS} />);
    await screen.findByRole("button", { name: /Create and preview/ });
    await userEvent.type(screen.getByLabelText("Title"), TITLE);
    for (const [bad, said] of [["1.00000001", /at most 7 decimals/], ["0", /more than zero/], ["0.00", /more than zero/]] as const) {
      await userEvent.clear(screen.getByLabelText("Amount"));
      await userEvent.type(screen.getByLabelText("Amount"), bad);
      const button = screen.getByRole("button", { name: /Create and preview/ });
      expect((button as HTMLButtonElement).disabled).toBe(false);
      await userEvent.click(button);
      expect(screen.getByRole("alert").textContent).toMatch(said);
    }
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("shows a preview of the exact signed details and signs only the digest recomputed here", async () => {
    const payload = payloadFor();
    const calls = server(routes(payload));
    const get = passkey();
    render(<NewInvoice businessId={BUSINESS} />);
    await fill();
    await click("Create and preview");
    await screen.findByRole("heading", { name: "Check what will be signed" });
    const created = calls.find((c) => c.method === "POST" && c.url.endsWith("/invoices"));
    expect(created!.body).toEqual({ title: TITLE, details: DETAILS, assetId: "stellar:cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472:1:XLM:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC:7", amountAtoms: "125000000", expiresInSeconds: 604800 });
    expect(text()).toContain(payload.digest);
    expect(text()).toContain(RECIPIENT_G);
    expect(text()).toContain("Not verified");
    expect(text()).toContain("Two rounds of changes.");
    await approveIssue();
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/issue"))).toBe(true));
    // The passkey challenge is the digest recomputed in the browser, byte for byte.
    const digestBytes = Uint8Array.from(payload.digest.match(/../g)!, (h) => parseInt(h, 16));
    expect(toBase64Url(get.mock.calls[0]![0].publicKey.challenge)).toBe(toBase64Url(digestBytes));
    const issue = calls.find((c) => c.url.endsWith("/issue"))!;
    expect(issue.body!.digest).toBe(payload.digest);
    expect(issue.body!.assertion).toEqual({ credentialId: toBase64Url(new Uint8Array([1, 2, 4])), clientDataJSON: toBase64Url(new Uint8Array([1, 2, 4])), authenticatorData: toBase64Url(new Uint8Array([1, 2, 4])), signature: toBase64Url(new Uint8Array([1, 2, 4])) });
    await waitFor(() => expect(location.hash).toBe(`#/invoices/${INVOICE}`));
  });

  it.each([
    ["a digest that is not the descriptor's", () => ({ ...payloadFor(), digest: "99".repeat(32) })],
    ["a receiving address the business did not set", () => payloadFor({ recipient: { kind: "CLASSIC_G", address: OTHER_G, bindingVersion: 1 } })],
    ["another amount", () => payloadFor({ amountAtoms: "1" })],
    ["another network", () => payloadFor({ networkId: "00".repeat(32) })],
  ] as [string, (p: ReturnType<typeof payloadFor>) => ReturnType<typeof payloadFor>][])("blocks signing on %s before any passkey prompt", async (_name, alter) => {
    const calls = server(routes(alter(payloadFor())));
    const get = passkey();
    render(<NewInvoice businessId={BUSINESS} />);
    await fill();
    await click("Create and preview");
    await screen.findByText(/Signing is blocked/);
    expect(text()).toContain("Nothing has been signed");
    const button = screen.getByRole("button", { name: "Approve and issue with passkey" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(get).not.toHaveBeenCalled();
    expect(calls.some((c) => c.url.endsWith("/issue"))).toBe(false);
  });

  it("lets the issuer pick the passkey on a server that runs no account service", async () => {
    const calls = server({ ...routes(payloadFor()), "GET /v1/account/passkeys": () => json({ error: { code: "CAPABILITY_UNAVAILABLE", requestId: "r1" } }, 503) });
    const get = passkey();
    render(<NewInvoice businessId={BUSINESS} />);
    await fill();
    await click("Create and preview");
    await screen.findByRole("heading", { name: "Check what will be signed" });
    await approveIssue();
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/issue"))).toBe(true));
    expect((get.mock.calls[0]![0].publicKey as { allowCredentials?: unknown[] }).allowCredentials).toEqual([]);
    // The page moves to the invoice once the answer is in; wait for it here, or it lands in the next test.
    await waitFor(() => expect(location.hash).toBe(`#/invoices/${INVOICE}`));
  });

  it("sends nothing when the passkey prompt is cancelled", async () => {
    const calls = server(routes(payloadFor()));
    passkey(async () => null);
    render(<NewInvoice businessId={BUSINESS} />);
    await fill();
    await click("Create and preview");
    await screen.findByRole("heading", { name: "Check what will be signed" });
    await approveIssue();
    await screen.findByText(/cancelled or timed out/);
    expect(calls.some((c) => c.url.endsWith("/issue"))).toBe(false);
    expect(location.hash).toBe("");
  });

  it("blocks signing when the server's draft changed the title or description the issuer typed", async () => {
    const altered = draftInvoiceOf(descriptorOf(), { title: "Changed title", details: DETAILS });
    const payload = { descriptor: { ...descriptorOf(), termsHash: sha(termsText("ab".repeat(32), "Changed title", DETAILS)) }, digest: "" };
    payload.digest = sha(encodeDescriptor(payload.descriptor));
    const calls = server({
      "GET /v1/businesses/[0-9a-f-]+": () => json(businessOf()),
      "POST /v1/businesses/[0-9a-f-]+/invoices": () => json(altered),
      "POST /v1/invoices/[0-9a-f-]+/signing-payload": () => json(payload),
      "GET /v1/account/passkeys": () => json(PASSKEYS),
    });
    const get = passkey();
    render(<NewInvoice businessId={BUSINESS} />);
    await fill();
    await click("Create and preview");
    await screen.findByText(/Signing is blocked/);
    expect(text()).toContain("The draft's title differs from what you typed.");
    expect((screen.getByRole("button", { name: "Approve and issue with passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect(get).not.toHaveBeenCalled();
    expect(calls.some((c) => c.url.endsWith("/issue"))).toBe(false);
  });

  it("does not say issued when the issued invoice differs from what was signed, or came back as a draft", async () => {
    const payload = payloadFor();
    server(routes(payload, { ...invoiceOf(payload.descriptor, { status: "ISSUED" }), amountAtoms: "1" }));
    passkey();
    render(<NewInvoice businessId={BUSINESS} />);
    await fill();
    await click("Create and preview");
    await screen.findByRole("heading", { name: "Check what will be signed" });
    await approveIssue();
    await screen.findByText(/did not come back as issued with exactly the details/);
    expect(location.hash).toBe("");
  });

  it("does not say issued when the server answers with a draft or another digest", async () => {
    const payload = payloadFor();
    server(routes(payload, draft));
    passkey();
    render(<NewInvoice businessId={BUSINESS} />);
    await fill();
    await click("Create and preview");
    await screen.findByRole("heading", { name: "Check what will be signed" });
    await approveIssue();
    await screen.findByText(/did not come back as issued/);
    expect(location.hash).toBe("");
    expect(text()).not.toContain("Awaiting payment");
  });

  it("refuses to start when the business has no receiving address", async () => {
    server({ "GET /v1/businesses/[0-9a-f-]+": () => json(businessOf({ receiving: null })), "POST /v1/businesses/[0-9a-f-]+/invoices": () => json(draft) });
    render(<NewInvoice businessId={BUSINESS} />);
    await screen.findByText(/No receiving address is set/);
    expect((screen.getByRole("button", { name: /Create and preview/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("an invoice page", () => {
  const d = descriptorOf();
  const base = (over: Partial<ReturnType<typeof invoiceOf>> = {}, roles: Role[] = ["OWNER", "BILLING", "WALLET"]) => {
    const invoice = invoiceOf(d, over);
    const biz = businessOf({ roles });
    const table: Record<string, Answer> = {
      "GET /v1/invoices/[0-9a-f-]+": () => json(invoice),
      "GET /v1/businesses/[0-9a-f-]+": () => json(biz),
      "POST /v1/invoices/[0-9a-f-]+/void": () => json({ ...invoice, status: "VOID" }),
      "POST /v1/invoices/[0-9a-f-]+/links": () => json({ linkId: PAYMENT, token: "t".repeat(43) }),
      "POST /v1/invoices/[0-9a-f-]+/links/[0-9a-f-]+/revoke": () => json({ ok: true }),
      "POST /v1/invoices/[0-9a-f-]+/payments/[0-9a-f-]+/resolve": () => json({ ...invoice, payments: invoice.payments.map((p) => p.id === PAYMENT ? { ...p, resolution: "REFUNDED", refundTxHash: REFUND_HASH } : p) }),
    };
    return { calls: server(table), invoice };
  };

  it("says awaiting payment for an issued invoice and never paid from the status word alone", async () => {
    base();
    render(<InvoiceView id={INVOICE} />);
    await screen.findByText("Awaiting payment");
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    cleanup();
    base({ status: "PAID", payments: [] });
    render(<InvoiceView id={INVOICE} />);
    await screen.findByText("Needs a look");
    expect(text()).toContain("no payment matching what was signed");
  });

  it("shows Paid only with a verified settling payment, and its receipt opens", async () => {
    base({ status: "PAID", payments: [paymentRowOf(d)] });
    render(<InvoiceView id={INVOICE} />);
    await waitFor(() => expect(screen.getAllByText("Paid", { selector: ".status" }).length).toBeGreaterThan(0));
    expect(screen.getByRole("link", { name: "Open receipt" }).getAttribute("href")).toBe(`#/invoices/${INVOICE}/receipts/${PAYMENT}`);
  });

  it.each([
    ["underpaid", paymentRowOf(d, { settles: false, exception: "UNDER" })],
    ["overpaid", paymentRowOf(d, { settles: false, exception: "OVER" })],
    ["late", paymentRowOf(d, { settles: false, exception: "LATE" })],
    ["duplicate", paymentRowOf(d, { settles: false, exception: "DUPLICATE" })],
    ["wrong asset", paymentRowOf(d, { settles: false, exception: "WRONG_ASSET" })],
  ])("names a %s payment, says it does not pay, gives advice and offers the right decisions", async (_name, row) => {
    base({ status: "ISSUED", openExceptions: 1, payments: [row] });
    render(<InvoiceView id={INVOICE} />);
    await screen.findByText(/did not pay this invoice/);
    expect(text()).toMatch(row.exception === "DUPLICATE" ? /Do not count it again/ : /does not pay the invoice/i);
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    const refund = await screen.findByRole("button", { name: "Record a refund" });
    if (row.exception === "LATE") expect(await screen.findByRole("button", { name: "Accept the payment" })).toBeTruthy();
    else expect(screen.queryByRole("button", { name: "Accept the payment" })).toBeNull();
    expect(refund).toBeTruthy();
  });

  it("refuses a refund without a proven ledger transaction hash and then records it with the hash and note", async () => {
    const flow = base({ status: "ISSUED", openExceptions: 1, payments: [paymentRowOf(d, { settles: false, exception: "UNDER" })] });
    render(<InvoiceView id={INVOICE} />);
    await userEvent.click(await screen.findByRole("button", { name: "Record a refund" }));
    await userEvent.click(screen.getByRole("button", { name: "Record a refund" }));
    expect(screen.getByRole("alert").textContent).toMatch(/64-character lowercase hex/);
    expect(flow.calls.some((c) => c.url.includes("/resolve"))).toBe(false);
    await userEvent.type(screen.getByLabelText("Refund transaction hash"), REFUND_HASH);
    await userEvent.type(screen.getByLabelText("Note"), "Sent back by mistake");
    await userEvent.click(screen.getByRole("button", { name: "Record a refund" }));
    await waitFor(() => expect(flow.calls.some((c) => c.url.includes("/resolve"))).toBe(true));
    expect(flow.calls.find((c) => c.url.includes("/resolve"))!.body).toEqual({ action: "REFUND", refundTxHash: REFUND_HASH, note: "Sent back by mistake" });
  });

  it("lets a late payment be accepted with a note, and a viewer gets no decision controls", async () => {
    const flow = base({ status: "ISSUED", openExceptions: 1, payments: [paymentRowOf(d, { settles: false, exception: "LATE" })] });
    render(<InvoiceView id={INVOICE} />);
    await userEvent.click(await screen.findByRole("button", { name: "Accept the payment" }));
    await userEvent.type(screen.getByLabelText("Note"), "Agreed by email");
    await userEvent.click(screen.getByRole("button", { name: "Accept the payment" }));
    await waitFor(() => expect(flow.calls.some((c) => c.url.includes("/resolve"))).toBe(true));
    expect(flow.calls.find((c) => c.url.includes("/resolve"))!.body).toEqual({ action: "ACCEPT", note: "Agreed by email" });
    cleanup();
    base({ status: "ISSUED", openExceptions: 1, payments: [paymentRowOf(d, { settles: false, exception: "UNDER" })] }, ["VIEWER"]);
    render(<InvoiceView id={INVOICE} />);
    await screen.findByText(/did not pay this invoice/);
    expect(screen.queryByRole("button", { name: "Record a refund" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Void invoice" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create checkout link" })).toBeNull();
  });

  it("warns that money from another chain may still arrive, before and after voiding, and names where a refund goes", async () => {
    base({ bridgeLateUntil: "2026-12-23T15:00:00.000Z" });
    render(<InvoiceView id={INVOICE} />);
    await screen.findByText(/Somebody may be paying this from another chain/);
    await click(`Void invoice #${42}`);
    expect(text()).toContain("may still arrive, and you would have to return it");
    cleanup();
    const notice = "Money already on its way from another chain may still arrive at your account.";
    base({ status: "VOID", notice, openExceptions: 1, payments: [paymentRowOf(d, { settles: false, exception: "UNDER", refundTo: RECIPIENT_C })] });
    render(<InvoiceView id={INVOICE} />);
    await screen.findByText(notice);
    expect(text()).toContain("Send a refund to");
  });

  it("voids only after asking, and makes a link shown once that can be revoked", async () => {
    const flow = base();
    render(<InvoiceView id={INVOICE} />);
    await screen.findByRole("button", { name: `Void invoice #${42}` });
    await click(`Void invoice #${42}`);
    expect(text()).toContain("Money already sent is not cancelled");
    expect(flow.calls.some((c) => c.url.endsWith("/void"))).toBe(false);
    await click("Void it");
    await waitFor(() => expect(flow.calls.some((c) => c.url.endsWith("/void"))).toBe(true));
    await screen.findByText("Void");
    expect(text()).toContain("It cannot be paid");

    cleanup();
    const second = base();
    render(<InvoiceView id={INVOICE} />);
    await screen.findByRole("button", { name: "Create checkout link" });
    await click("Create checkout link");
    await screen.findByText(/shown only once/);
    expect(text()).toContain(`#/checkout/${"t".repeat(43)}`);
    expect(document.title).not.toContain("t".repeat(43));
    expect(JSON.stringify({ ...localStorage })).not.toContain("t".repeat(43));
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("t".repeat(43));
    expect(second.calls.find((c) => c.url.endsWith("/links"))!.body).toEqual({});
    await click("Hide it");
    expect(text()).not.toContain(`#/checkout/${"t".repeat(43)}`);
  });

  it("never shows Paid or acts on an invoice whose title or amount was changed after signing", async () => {
    const tampered = invoiceOf(d, { status: "PAID", payments: [paymentRowOf(d)], title: "Changed after signing" });
    server({
      "GET /v1/invoices/[0-9a-f-]+": () => json(tampered),
      "GET /v1/businesses/[0-9a-f-]+": () => json(businessOf()),
    });
    render(<InvoiceView id={INVOICE} />);
    await screen.findByText(/These invoice details do not match what was signed/);
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open receipt" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Void invoice/ })).toBeNull();
  });
});

describe("a payment receipt", () => {
  const d = descriptorOf();
  it("is issued only for the verified settling payment, with full addresses and the not-tax-invoice note", async () => {
    server({ "GET /v1/invoices/[0-9a-f-]+": () => json(invoiceOf(d, { status: "PAID", payments: [paymentRowOf(d)] })) });
    render(<InvoiceReceipt invoiceId={INVOICE} paymentId={PAYMENT} />);
    await screen.findByText("Paid", { selector: ".status" });
    expect(text()).toContain(RECIPIENT_G);
    expect(text()).toContain(OTHER_G);
    expect(screen.getAllByRole("link", { name: /Transaction/ }).some((a) => a.getAttribute("href")!.includes(`/tx/${TX}`))).toBe(true);
    expect(text()).toContain("not a tax invoice");
    expect(text()).toContain("Not verified");
    expect(text()).toContain("12.5 XLM");
  });

  it.each([
    ["an underpaid payment", paymentRowOf(d, { settles: false, exception: "UNDER" })],
    ["a payment for another amount", paymentRowOf(d, { amountAtoms: "1" })],
    ["a payment to another address", paymentRowOf(d, { toAddress: OTHER_G })],
    ["a payment with no transaction", paymentRowOf(d, { txHash: null })],
  ])("is refused for %s without ever saying Paid", async (_name, row) => {
    server({ "GET /v1/invoices/[0-9a-f-]+": () => json(invoiceOf(d, { status: "PAID", payments: [row] })) });
    render(<InvoiceReceipt invoiceId={INVOICE} paymentId={PAYMENT} />);
    await screen.findByText(/did not pay this invoice/);
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    expect(text()).not.toContain("Download receipt");
  });

  it("is refused when the invoice itself was altered", async () => {
    server({ "GET /v1/invoices/[0-9a-f-]+": () => json(invoiceOf(d, { status: "PAID", payments: [paymentRowOf(d)], amountAtoms: "1" })) });
    render(<InvoiceReceipt invoiceId={INVOICE} paymentId={PAYMENT} />);
    await screen.findByText(/did not pay this invoice/);
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
  });
});
