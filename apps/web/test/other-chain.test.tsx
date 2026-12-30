// @vitest-environment jsdom
/**
 * LOCAL_UNIT. Paying a checkout from another chain against a SIMULATED server. No chain, wallet or relayer takes part,
 * so nothing here is evidence that money moves.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArrivalStatus } from "@sync-stellar/schemas";
import { USDC } from "../../../packages/registry/src/index.ts";
import { CheckoutPage } from "../src/views/business/Checkout.tsx";
import { forgetCheckoutToken } from "../src/lib/invoices.ts";
import { json, refusal } from "./helpers.ts";
import { ARRIVAL_ID, quoteAndBurn } from "./arrival-fixtures.ts";
import { checkoutOf, descriptorOf, GUEST, OTHER_G, receiptOf, RECIPIENT_C, TX_HASH } from "./business-fixtures.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

type Call = { method: string; url: string; body: Record<string, unknown> | undefined };
function server(table: Record<string, () => Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call: Call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    for (const [pattern, answer] of Object.entries(table)) if (new RegExp(`^${pattern}$`).test(`${call.method} ${url.split("?")[0]}`)) return answer();
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  return calls;
}
const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
const text = () => document.body.textContent ?? "";
const TOKEN = "A".repeat(43);
const HASH = `0x${"7a".repeat(32)}`;
const OFFER = { sourceDomain: 26, sourceName: "Arc testnet", sourceToken: "0x3600000000000000000000000000000000000000", minutes: 16, maxHours: 6 };

const d = descriptorOf({ assetId: USDC.id, amountAtoms: "50000000" });
const offered = checkoutOf(d, { arrivals: OFFER });
// The made-up invoice has fixed dates, so the clock stands inside them.
const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const soon = NOW / 1000 + 3600;
const made = (over: object = {}) => quoteAndBurn({ payee: d.recipient.address, claimId: offered.reference, atoms: 50_000_000n, recovery: GUEST, expiresAt: soon, ...over });
const statusOf = (state: ArrivalStatus["state"], over: Partial<ArrivalStatus> = {}): ArrivalStatus => ({
  id: ARRIVAL_ID, kind: "INVOICE", state, claimId: offered.reference, amountAtoms: "50000000", minReceivedAtoms: "50000000",
  recipient: made().quote.summary!.recipientAddress, payee: d.recipient.address, recovery: GUEST, expiresAt: soon, sources: [], creditTxHash: null,
  creditedAtoms: null, recoveries: [], note: null, outlook: null, ...over,
});
const routes = (extra: Record<string, () => Response> = {}): Record<string, () => Response> => ({
  "POST /v1/checkout": () => json(offered),
  "POST /v1/checkout/arrival/latest": () => json({ arrival: null }),
  "POST /v1/checkout/arrival": () => json(made().quote),
  "POST /v1/checkout/arrival/burn": () => json(made().burn),
  "POST /v1/checkout/arrival/source": () => json({ ok: true }),
  "POST /v1/checkout/arrival/status": () => json(statusOf("AWAITING_SOURCE")),
  ...extra,
});
function open(member = false) {
  location.hash = `#/checkout/${TOKEN}`;
  return render(<CheckoutPage member={member} />);
}
async function review() {
  await userEvent.type(await screen.findByLabelText("Your Stellar address for money that comes back"), GUEST);
  await click("See what it would do");
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); sessionStorage.clear(); forgetCheckoutToken(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); sessionStorage.clear(); forgetCheckoutToken(); location.hash = ""; });

describe("paying from another chain", () => {
  it("is not shown at all where the server offers none", async () => {
    server(routes({ "POST /v1/checkout": () => json({ ...offered, arrivals: null }) }));
    open();
    await screen.findByText(/What you are paying/);
    expect(text()).not.toContain("another chain");
  });

  it("counts one minute as one", async () => {
    server(routes({ "POST /v1/checkout": () => json({ ...offered, arrivals: { ...OFFER, minutes: 1 } }) }));
    open();
    await screen.findByText(/It usually takes about 1 minute to arrive\./);
    await review();
    await screen.findByText("About 1 minute");
    expect(text()).not.toContain("1 minutes");
  });

  it("says why when the server will not quote, with no way to send", async () => {
    server(routes({ "POST /v1/checkout/arrival": () => json({ id: null, canBurn: false, reason: "CCTP_ROUTE_DISABLED", pair: null, claimId: null, expiresAt: null, summary: null }) }));
    open();
    await review();
    await screen.findByText("Paying from another chain is switched off on this server.");
    expect(screen.queryByRole("button", { name: /two calls/ })).toBeNull();
  });

  it("tells everything before anything is held, and follows the money without calling it paid early", async () => {
    let status = statusOf("AWAITING_SOURCE");
    let live: typeof offered = offered;
    const calls = server(routes({ "POST /v1/checkout": () => json(live), "POST /v1/checkout/arrival/status": () => json(status) }));
    open();
    await review();
    await screen.findByText("Read this before you send");
    for (const needed of ["Arc testnet", "5 USDC", made().quote.summary!.recipientAddress, GUEST, "About 16 minutes", "Send only once", "Nothing is held yet",
      "up to 6 hours", "only when the money has arrived and is confirmed", "Money that arrives later comes back to", "the server's word"]) {
      expect(text()).toContain(needed);
    }
    expect(calls.some((c) => c.url.endsWith("/burn"))).toBe(false);
    await click("Show the two calls (once)");
    await screen.findByDisplayValue(made().burn.burn.data);
    expect(text()).toContain("Waiting for your burn");
    // No second way of paying beside money that may be moving.
    expect(screen.queryByRole("button", { name: /Connect your testnet wallet/ })).toBeNull();
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(TOKEN);
    await userEvent.type(screen.getByLabelText("Burn transaction hash"), HASH);
    await click("Report it");
    expect(calls.find((c) => c.url.endsWith("/source"))!.body).toMatchObject({ id: ARRIVAL_ID, txHash: HASH, checkoutToken: TOKEN });
    for (const [state, label] of [["BRIDGING", "On its way"], ["CREDITED", "Arrived, not yet recorded on the invoice"],
      ["RECOVERY_NEEDED", "Cannot pay, coming back"], ["RECOVERED", "Came back"]] as const) {
      status = statusOf(state, state === "RECOVERY_NEEDED" ? { outlook: "This cannot pay. The money goes back to you." } : {});
      await click("Check again");
      await screen.findByText(label);
      expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    }
    status = statusOf("CREDITED", { creditTxHash: TX_HASH });
    // The invoice reading PAID without a receipt is still not paid.
    live = { ...offered, status: "PAID" };
    await click("Check again");
    await screen.findByText("Arrived, not yet recorded on the invoice");
    expect(screen.queryByText("Paid", { selector: ".status" })).toBeNull();
    live = { ...offered, status: "PAID", receipt: receiptOf(d) };
    await click("Check again");
    await screen.findByText("Your money arrived and paid this invoice.");
  }, 30_000);

  it("offers nothing to send for a quote that pays somebody else", async () => {
    const calls = server(routes({ "POST /v1/checkout/arrival": () => json(made({ payee: OTHER_G }).quote) }));
    open();
    await review();
    await screen.findByText("Do not send anything.");
    expect(screen.queryByRole("button", { name: /two calls/ })).toBeNull();
    expect(calls.some((c) => c.url.endsWith("/burn"))).toBe(false);
  });

  it("shows no calls when they differ from what was quoted", async () => {
    const other = made({ atoms: 60_000_000n }).burn;
    server(routes({ "POST /v1/checkout/arrival/burn": () => json(other) }));
    open();
    await review();
    await userEvent.click(await screen.findByRole("button", { name: "Show the two calls (once)" }));
    await screen.findByText("Do not send anything.");
    expect(screen.queryByDisplayValue(other.burn.data)).toBeNull();
    expect(screen.queryByDisplayValue(other.approve.data)).toBeNull();
  });

  it("follows a member's own earlier transfer after a reload, and hides paying twice", async () => {
    server(routes({
      "POST /v1/checkout": () => json({ ...offered, status: "PAYMENT_PENDING", arrivals: null }),
      "GET /v1/me/balances": () => json({ networkId: "ab".repeat(32), account: { address: GUEST, deployed: true, balances: [] }, wallets: [] }),
      "POST /v1/bridge-arrivals/latest": () => json({ arrival: statusOf("AWAITING_ATTESTATION", { sources: [{ txHash: HASH, state: "SENT", reason: null, destinationTxHash: null }] }) }),
      [`GET /v1/bridge-arrivals/${ARRIVAL_ID}`]: () => json(statusOf("AWAITING_ATTESTATION")),
    }));
    open(true);
    await screen.findByText("Paying from another chain");
    await screen.findByText("On its way");
    expect(screen.queryByRole("button", { name: /from your account/ })).toBeNull();
  });

  it("warns a guest about a transfer started elsewhere, saying nothing of who sent it", async () => {
    server(routes({
      "POST /v1/checkout": () => json({ ...offered, arrivals: null }),
      "POST /v1/checkout/arrival/latest": () => json({ arrival: { state: "BRIDGING", amountAtoms: "50000000", createdAt: "2026-12-23T09:00:00.000Z", expiresAt: soon } }),
    }));
    open();
    await waitFor(() => expect(text()).toContain("do not send it again"));
    expect(text()).toContain("on its way");
  });
});

describe("a chain, token or address that is not supported", () => {
  // Nothing may be asked for that could lead to money leaving the source chain, and no call may be on the screen.
  const asked = (calls: Call[]) => calls.filter((c) => c.method === "POST" && /\/arrival(\/burn)?$|\/bridge-arrivals(\/[^/]+\/burn)?$/.test(c.url));
  const nothingToSend = () => {
    expect(screen.queryByRole("button", { name: /two calls/ })).toBeNull();
    expect(screen.queryByRole("textbox", { name: /Burn|Approval/ })).toBeNull();
    for (const call of [made().burn.approve.data, made().burn.burn.data]) expect(screen.queryByDisplayValue(call)).toBeNull();
  };
  const xlm = descriptorOf({ amountAtoms: "50000000" });

  it.each([
    ["another source chain", { arrivals: { ...OFFER, sourceDomain: 6, sourceName: "Another chain" } }, "a source chain other than Arc testnet", d],
    ["another token on that chain", { arrivals: { ...OFFER, sourceToken: `0x${"12".repeat(20)}` } }, "a token other than USDC on Arc testnet", d],
    ["an invoice in another asset", { arrivals: OFFER }, "Only a USDC invoice can be paid from another chain.", xlm],
  ] as const)("says why for an offer naming %s, and asks the server nothing", async (_name, over, reason, signed) => {
    const calls = server(routes({ "POST /v1/checkout": () => json(checkoutOf(signed, over)) }));
    open();
    await waitFor(() => expect(text()).toContain(reason));
    expect(screen.queryByRole("button", { name: "See what it would do" })).toBeNull();
    expect(screen.queryByLabelText("Your Stellar address for money that comes back")).toBeNull();
    expect(asked(calls)).toEqual([]);
    nothingToSend();
  });

  it.each([
    ["half an address", GUEST.slice(0, 30)],
    ["a contract", RECIPIENT_C],
    ["one mistyped letter", `${GUEST.slice(0, -1)}${GUEST.endsWith("A") ? "B" : "A"}`],
  ])("says why for a refund address that is %s, and asks the server nothing", async (_name, typed) => {
    const calls = server(routes());
    open();
    const field = await screen.findByLabelText("Your Stellar address for money that comes back");
    await userEvent.type(field, `${typed}{Enter}`);
    expect(text()).toContain("That is not a Stellar account address.");
    expect(screen.getByRole("button", { name: "See what it would do" })).toHaveProperty("disabled", true);
    expect(asked(calls)).toEqual([]);
    nothingToSend();
  });

  it.each([
    ["ACCOUNT_NOT_VERIFIED", "An account this needs could not be confirmed"],
    ["CCTP_UNSUPPORTED_TOKEN", "Paying with that token is not available."],
    ["CCTP_BLOCKED_PROVIDER", "Paying from that chain is not available."],
  ])("shows a reason when the server refuses the quote with %s, and asks for no calls", async (reason, shownAs) => {
    const calls = server(routes({ "POST /v1/checkout/arrival": () => json({ id: null, canBurn: false, reason, pair: null, claimId: null, expiresAt: null, summary: null }) }));
    open();
    await review();
    await waitFor(() => expect(text()).toContain(shownAs));
    expect(calls.some((c) => c.url.endsWith("/burn"))).toBe(false);
    nothingToSend();
  });

  it("shows a reason when the business's account stops passing as the calls are asked for, and shows none", async () => {
    server(routes({ "POST /v1/checkout/arrival/burn": () => refusal("ACCOUNT_NOT_VERIFIED", 409) }));
    open();
    await review();
    await userEvent.click(await screen.findByRole("button", { name: "Show the two calls (once)" }));
    await waitFor(() => expect(text()).toContain("the business's receiving address"));
    expect(screen.queryByDisplayValue(made().burn.burn.data)).toBeNull();
    expect(screen.queryByDisplayValue(made().burn.approve.data)).toBeNull();
  });

  it.each([
    ["when the calls are asked for", { "POST /v1/checkout/arrival/burn": () => refusal("INVOICE_NOT_PAYABLE", 409) }, true],
    ["when a summary is asked for", { "POST /v1/checkout/arrival": () => refusal("INVOICE_NOT_PAYABLE", 409) }, false],
  ] as const)("takes its summary and buttons away once the invoice is cancelled, %s", async (_when, refused, quoted) => {
    let cancelled = false;
    server(routes({ ...refused, "POST /v1/checkout": () => json(cancelled ? { ...offered, status: "VOID" } : offered) }));
    open();
    if (!quoted) cancelled = true;
    await screen.findByText(/It usually takes about/);
    await review();
    if (quoted) {
      cancelled = true;
      await userEvent.click(await screen.findByRole("button", { name: "Show the two calls (once)" }));
    }
    await screen.findByText(/This invoice was voided by the business/);
    nothingToSend();
    expect(screen.queryByRole("button", { name: "See what it would do" })).toBeNull();
  });

  it("keeps the page as it is when a refusal leaves the invoice open", async () => {
    server(routes({ "POST /v1/checkout/arrival/burn": () => refusal("ACCOUNT_NOT_VERIFIED", 409), "POST /v1/checkout": () => json(offered) }));
    open();
    await review();
    await userEvent.click(await screen.findByRole("button", { name: "Show the two calls (once)" }));
    await waitFor(() => expect(text()).toContain("the business's receiving address"));
    expect(text()).not.toContain("so it cannot be paid");
    expect(screen.getByRole("heading", { name: "Pay from another chain" })).toBeTruthy();
  });

  it("offers no calls for a quote built for another source chain", async () => {
    const quote = made().quote;
    const calls = server(routes({ "POST /v1/checkout/arrival": () => json({ ...quote, summary: { ...quote.summary!, sourceChainId: 1 } }) }));
    open();
    await review();
    await screen.findByText("Do not send anything.");
    expect(text()).toContain("It is for another source chain than Arc testnet.");
    expect(calls.some((c) => c.url.endsWith("/burn"))).toBe(false);
    nothingToSend();
  });
});
