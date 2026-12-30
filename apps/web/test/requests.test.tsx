// @vitest-environment jsdom
/**
 * LOCAL_UNIT. Requests for money, receipts, notices and chat cards over a stubbed server. Nothing here reaches a
 * server, a wallet, a passkey or a network.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { PaymentDto, PaymentRequestDto, TransferReceiptDto } from "@sync-stellar/schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askedFor, clearPaymentMemory, remember } from "../src/lib/asked.ts";
import { framed } from "../src/lib/framed.ts";
import { plain } from "../src/lib/plain.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";
import type { PeopleLive } from "../src/lib/usePeople.ts";
import { RequestCard, RequestForm } from "../src/ui/RequestCards.tsx";
import { DirectChat } from "../src/views/DirectChat.tsx";
import { PaymentView } from "../src/views/Payment.tsx";
import { Notices, OtherRequests, ReceiptPage } from "../src/views/Requests.tsx";
import { api } from "../src/lib/api.ts";
import { useResource } from "../src/lib/hooks.ts";
import { WalletActivity } from "../src/views/WalletActivity.tsx";
import { json, refusal, TX } from "./helpers.ts";

const PERSON = "99999999-1111-4111-8111-999999999999";
const REQUEST = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const RECEIPT = "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb";
const CHAT = "cccccccc-1111-4111-8111-cccccccccccc";
const INTENT = "12".repeat(32);
const ADDRESS = `C${"A".repeat(55)}`;

type Call = { method: string; url: string; body: Record<string, unknown> | undefined };
function server(table: Record<string, (call: Call) => Response | undefined>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    const path = `${call.method} ${url.split("?")[0]}`;
    for (const [pattern, answer] of Object.entries(table)) {
      if (new RegExp(`^${pattern}$`).test(path)) {
        const made = answer(call);
        if (made) return made;
      }
    }
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  return calls;
}

// A name that tries to reorder what is written around it.
const HOSTILE = "Ravi‮ Example";
const ravi = { userId: PERSON, username: "ravi", displayName: HOSTILE, photo: null, relation: "CONTACT" as const, requestId: null, chatId: CHAT };
const people: PeopleLive = {
  data: { contacts: [ravi], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [{ chatId: CHAT, person: ravi, open: true, lastSeq: "2", unread: 0, preview: null, at: null } as never], unread: { messages: 0, requests: 0 }, cursor: "0" },
  error: null, loading: false, reload: () => {}, set: () => {}, stream: "live", listen: () => () => {},
};
const request = (over: Partial<PaymentRequestDto> = {}): PaymentRequestDto => ({
  id: REQUEST, direction: "INCOMING", personId: PERSON, assetId: ASSET_IDS.USDC, amountAtoms: "50000000", note: "<img src=x onerror=alert(1)> dinner",
  createdAt: "2026-12-23T10:00:00.000Z", expiresAt: "2026-12-30T10:00:00.000Z", state: "open", ending: null, attention: null, intentId: null, payments: [], ...over,
});
const receipt = (over: Partial<TransferReceiptDto> = {}): TransferReceiptDto => ({
  id: RECEIPT, direction: "RECEIVED", personId: PERSON, assetId: ASSET_IDS.XLM, amountAtoms: "70000000", ownAddress: ADDRESS, toAddress: null, fee: null,
  txHash: TX, ledger: 100, confirmedAt: "2026-12-23T10:00:00.000Z", requestId: null, intentId: null, ...over,
});
const card = (over: Partial<PaymentRequestDto> = {}) => <RequestCard request={request(over)} people={people} onChange={() => {}} />;
const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
const text = () => document.body.textContent!;
const buttons = () => screen.queryAllByRole("button").map((b) => b.textContent);

beforeEach(() => sessionStorage.clear());
afterEach(() => { cleanup(); clearPaymentMemory(); vi.unstubAllGlobals(); location.hash = ""; });

describe("a request card", () => {
  it("shows a note and a name as plain, isolated text and marks the note as not signed", () => {
    render(card());
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText("<img src=x onerror=alert(1)> dinner").tagName).toBe("BDI");
    expect(text()).toContain("Note, not signed:");
    expect(document.querySelector("bdi.who-name")!.textContent).toBe(HOSTILE);
    expect(text()).toContain("@ravi");
    expect(plain(HOSTILE)).toBe("Ravi Example");
    expect(plain("a؜⁦⁩b")).toBe("ab");
  });

  it.each([null, "REQUESTER_CANCELLED" as const])("never offers paying while still checking (ending %s)", (ending) => {
    render(card({ state: "paying", intentId: INTENT, ending }));
    expect(screen.getByText("Still checking")).toBeTruthy();
    expect(buttons().filter((b) => /pay|approve|review/i.test(b!))).toEqual([]);
    expect(screen.getByRole("link", { name: "Open the payment" }).getAttribute("href")).toBe(`#/wallet/payments/${INTENT}`);
    expect(buttons().includes("Give up this attempt")).toBe(ending === null);
    expect(screen.queryByText("Paid", { exact: true })).toBeNull();
  });

  it.each([["paid", "Paid"], ["declined", "Declined"], ["cancelled", "Cancelled"], ["expired", "Expired"], ["attention", "Needs a look"]] as const)(
    "offers no payment once %s", (state, label) => {
      render(card({ state }));
      expect(screen.getByText(label, { exact: true })).toBeTruthy();
      expect(buttons()).toEqual([]);
    });

  it("says when money did not reach the address that was asked for", () => {
    render(card({ state: "attention", payments: [{ receiptId: RECEIPT, assetId: ASSET_IDS.XLM, amountAtoms: "1", txHash: TX, toRequester: false }] }));
    expect(text()).toContain("The money did not reach the address that was asked for.");
    expect(text()).toContain("Paid in another asset than asked.");
    expect(text()).toContain("Another amount than asked.");
  });

  it("names no asset it does not know and offers no payment of it", () => {
    render(card({ assetId: `${ASSET_IDS.USDC}x` }));
    expect(text()).toContain("of an unknown asset");
    expect(buttons()).not.toContain("Pay");
  });

  it("declines only after asking", async () => {
    const calls = server({ "POST /v1/payment-requests/.*/decline": () => json(request({ state: "declined" })) });
    render(card());
    await click(/^Decline the request/);
    expect(calls).toHaveLength(0);
    await click("Decline it");
    await waitFor(() => expect(calls).toHaveLength(1));
  });

  const pay = () => {
    const payment: PaymentDto = {
      id: INTENT, kind: "PAYMENT", activatesAccount: false, state: "DRAFT", reason: null, source: { type: "ACCOUNT", address: ADDRESS },
      payee: { type: "PERSON", address: ADDRESS, personId: PERSON, groupId: null, name: null }, asset: "USDC", amountAtoms: "50000000", feeMode: "USDC",
      maxFeeAtoms: "5000000", fee: null, expiresAt: null, createdAt: "2026-12-23T10:00:00.000Z", txHash: null, closed: false, next: ["QUOTE"],
    };
    return {
      "POST /v1/payment-requests/.*/pay": () => json({ intentId: INTENT, request: request({ state: "paying", intentId: INTENT }) }),
      "GET /v1/payment-intents/.*": () => json(payment),
      "POST /v1/payment-intents/.*/quote": () => json(payment),
    };
  };

  it("starts the payment with only the payer's choices and remembers what was on screen", async () => {
    const calls = server(pay());
    render(card());
    await click("Pay");
    await click("Review paying 5 USDC");
    await waitFor(() => expect(location.hash).toBe(`#/wallet/payments/${INTENT}`));
    expect(calls.find((c) => c.url.endsWith("/pay"))!.body).toEqual({ source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: "5000000" });
    expect(askedFor(INTENT)).toEqual({ kind: "PAYMENT", asset: "USDC", atoms: "50000000", feeMode: "USDC", maxFeeAtoms: "5000000", wallet: null, personId: PERSON,
      // Kept so that a payment whose price stopped holding can be made again against the same request.
      again: { requestId: expect.any(String), body: { source: { type: "ACCOUNT" }, feeMode: "USDC", maxFeeAtoms: "5000000" } } });
  });

  it("pays the fee in the token sent when a linked wallet pays, and shows its whole address", async () => {
    const wallet = `G${"A".repeat(55)}`;
    const calls = server({
      ...pay(),
      "GET /v1/me/wallets": () => json({ networkId: "ab".repeat(32), account: null, linked: [{ id: RECEIPT, address: wallet, status: "VERIFIED", method: "SEP53_MESSAGE", capabilities: ["FUNDING_SOURCE"], verifiedAt: "2026-12-23T10:00:00.000Z" }] }),
    });
    render(card());
    await click("Pay");
    await userEvent.click(screen.getByLabelText("XLM"));
    await userEvent.selectOptions(await screen.findByLabelText("Pay from"), RECEIPT);
    expect(text()).toContain(wallet);
    await click("Review paying 5 USDC");
    await waitFor(() => expect(calls.find((c) => c.url.endsWith("/pay"))!.body).toEqual({ source: { type: "WALLET", walletId: RECEIPT }, feeMode: "USDC", maxFeeAtoms: "5000000" }));
  });
});

describe("asking for money", () => {
  it("refuses a note with hidden direction characters before sending anything", async () => {
    const calls = server({});
    render(<RequestForm personId={PERSON} onSent={() => {}} />);
    await userEvent.type(screen.getByLabelText("Amount"), "3");
    await userEvent.type(screen.getByLabelText("Note"), "pay‮me");
    await click("Send request");
    expect(screen.getByRole("alert").textContent).toContain("hidden control");
    expect(calls).toHaveLength(0);
  });

  it("answers a refusal without telling a block from a removal", async () => {
    const calls = server({ "POST /v1/people/contacts/.*/payment-requests": () => refusal("CANNOT_REQUEST", 409) });
    render(<RequestForm personId={PERSON} onSent={() => {}} />);
    await userEvent.type(screen.getByLabelText("Amount"), "3");
    await click("Send request");
    await screen.findByText(/A request cannot be sent to this person/);
    expect(text()).not.toMatch(/block|remov/i);
    expect(calls[0]!.body).toEqual({ assetId: ASSET_IDS.XLM, amountAtoms: "30000000", note: null, expiresInSeconds: 604800 });
  });
});

describe("the wallet page's lists", () => {
  it("says requests are unavailable and shows no receipts", async () => {
    server({});
    function Parts() {
      const requests = useResource("requests", (signal) => api("listPaymentRequests", { signal }));
      return <><OtherRequests people={people} requests={requests} /><WalletActivity people={people} payments={[]} held={new Set()} /><Notices people={people} /></>;
    }
    render(<Parts />);
    await screen.findByText("Requests are not available on this server yet.");
    expect(screen.queryByText("Activity")).toBeNull();
    expect(screen.queryByRole("button", { name: /spreadsheet/ })).toBeNull();
    expect(screen.queryByText("New")).toBeNull();
  });

  it("shows an unread notice and marks it read", async () => {
    const calls = server({
      "GET /v1/payment-notices": () => json({ notices: [{ id: RECEIPT, kind: "PAID", requestId: REQUEST, personId: PERSON, createdAt: "2026-12-23T10:00:00.000Z", read: false }], unread: 1 }),
      "POST /v1/payment-notices/.*/read": () => json({ ok: true }),
    });
    render(<Notices people={people} />);
    await screen.findByText(/A request was paid, with/);
    await click(/^Mark read/);
    await waitFor(() => expect(calls.some((c) => c.url === `/v1/payment-notices/${RECEIPT}/read`)).toBe(true));
  });

  it("says on a receipt that the public ledger shows what the app does not", async () => {
    server({ "GET /v1/receipts/.*": () => json(receipt()) });
    render(<ReceiptPage id={RECEIPT} people={people} />);
    await screen.findByText("You received");
    expect(text()).toContain("Anyone who follows this transaction on the public ledger can see the sending address and the fee");
    expect(text()).toContain(ADDRESS);
  });
});

describe("cards in a direct chat", () => {
  const messages = { messages: [1, 2].map((n) => ({ seq: String(n), id: `00000000-0000-4000-8000-00000000000${n}`, chatId: CHAT, senderId: PERSON, text: `message ${n} paid 100 USDC`, sentAt: "2026-12-23T10:00:00.000Z" })), cursor: "2", open: true };
  const routes = {
    "GET /v1/chats/.*/messages": () => json(messages),
    "POST /v1/chats/.*/read": () => json({ ok: true }),
  };
  it("places each card after the message it followed, from the server's cards only", async () => {
    server({ ...routes, "GET /v1/chats/.*/cards": () => json({ cards: [{ id: RECEIPT, seq: "1", afterSeq: "1", kind: "REQUEST", createdAt: "2026-12-23T10:00:00.000Z", request: request(), receipt: null, intentId: null }], cursor: "1" }) });
    render(<DirectChat chatId={CHAT} me={REQUEST} people={people} />);
    await screen.findByText("message 2 paid 100 USDC");
    await screen.findByText(/asks you for/);
    const items = [...document.querySelectorAll("ol.messages > li")].map((li) => li.textContent!);
    expect(items).toHaveLength(3);
    expect(items[1]).toContain("asks you for");
    // Words in a message make no card and confirm nothing.
    expect(screen.queryByText("Confirmed", { exact: true })).toBeNull();
    expect(screen.getByRole("link", { name: "Send money" })).toBeTruthy();
  });

  it("offers no money actions where the server has none", async () => {
    server(routes);
    render(<DirectChat chatId={CHAT} me={REQUEST} people={people} />);
    await screen.findByText("message 2 paid 100 USDC");
    expect(screen.queryByRole("button", { name: "Request money" })).toBeNull();
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });
});

describe("a payment that is not settled", () => {
  const payment = (over: Partial<PaymentDto>): PaymentDto => ({
    id: INTENT, kind: "PAYMENT", activatesAccount: false, state: "QUOTED", reason: null, source: { type: "ACCOUNT", address: ADDRESS },
    payee: { type: "ADDRESS", address: ADDRESS, personId: null, groupId: null, name: null }, asset: "USDC", amountAtoms: "50000000", feeMode: "USDC",
    maxFeeAtoms: "5000000", fee: { asset: "USDC", atoms: "1" }, expiresAt: new Date(Date.now() + 60_000).toISOString(), createdAt: "2026-12-23T10:00:00.000Z",
    txHash: null, closed: false, next: ["SIGN", "QUOTE"], ...over,
  });
  const started = () => remember(INTENT, { kind: "PAYMENT", asset: "USDC", atoms: "50000000", feeMode: "USDC", maxFeeAtoms: "5000000", wallet: null, address: ADDRESS });

  it.each(["UNKNOWN", "FAILED", "EXPIRED", "CANCELLED", "SUBMITTED"] as const)("offers no approval or new fee while %s, even if the server lists them", async (state) => {
    started();
    const calls = server({ "GET /v1/payment-intents/.*": () => json(payment({ state })) });
    render(<PaymentView id={INTENT} />);
    await screen.findByRole("heading", { level: 1, name: "Payment" });
    await screen.findByText(state === "SUBMITTED" ? "Pending" : "May still go through");
    expect(buttons().filter((b) => /approve|fee|sign/i.test(b!))).toEqual([]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("shows an earlier unsettled attempt as still checking, with nothing to press", async () => {
    started();
    server({
      "GET /v1/payment-intents/[0-9a-f]+": () => json(payment({ next: ["SIGN"] })),
      "GET /v1/payment-intents": () => json({ payments: [] }),
      "GET /v1/me/balances": () => json({ networkId: "ab".repeat(32), account: null, wallets: [] }),
      "POST /v1/payment-intents/.*/signing-payload": () => refusal("PAYMENT_PENDING", 409),
    });
    render(<PaymentView id={INTENT} />);
    await screen.findByText("Still checking");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect((screen.getByRole("button", { name: "Approve with passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect(text()).not.toContain("then try again");
  });
});

it("knows when it is inside another page", () => {
  const top = {};
  expect(framed({ top, self: top })).toBe(false);
  expect(framed({ top, self: {} })).toBe(true);
});
