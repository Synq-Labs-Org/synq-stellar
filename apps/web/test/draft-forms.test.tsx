// @vitest-environment jsdom
/**
 * LOCAL_UNIT. Send and "ask for money" opened from a card: read once, filled only with what the server worked out, never
 * over what a person typed, and never sent without their own press. Nothing here reaches a server or a passkey.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askedFor, clearPaymentMemory } from "../src/lib/asked.ts";
import { draftRefIn } from "../src/lib/draft.ts";
import type { PeopleLive } from "../src/lib/usePeople.ts";
import { AskForMoney } from "../src/views/AskForMoney.tsx";
import { Send } from "../src/views/Send.tsx";
import {
  AMOUNT_SENTENCE, amountFilled, COIN_SENTENCE, gone, payment, PERSON_SENTENCE, personFilled, REF, request,
} from "./draft-fixtures.ts";
import { json, refusal } from "./helpers.ts";

const RAVI = "99999999-1111-4111-8111-999999999999";
const MEI = "88888888-1111-4111-8111-888888888888";
const INTENT = "12".repeat(32);

const contact = (userId: string, username: string, displayName: string) =>
  ({ userId, username, displayName, photo: null, relation: "CONTACT" as const, requestId: null, chatId: null, since: "2026-03-02T10:00:00.000Z", sharedGroups: [] });
const peopleOf = (contacts: ReturnType<typeof contact>[]): PeopleLive => ({
  data: { contacts, incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "0" },
  error: null, loading: false, reload: () => {}, set: () => {}, stream: "live", listen: () => () => {},
});
const people = peopleOf([contact(RAVI, "ravi", "Ravi Example"), contact(MEI, "mei", "Mei Example")]);
const made = {
  id: INTENT, kind: "PAYMENT", activatesAccount: false, state: "DRAFT", reason: null, source: { type: "ACCOUNT", address: `C${"A".repeat(55)}` },
  payee: { type: "PERSON", address: `C${"B".repeat(55)}`, personId: RAVI, groupId: null, name: "Ravi Example" },
  asset: "USDC", amountAtoms: "120000000", feeMode: "USDC", maxFeeAtoms: "5000000", fee: null, expiresAt: null, createdAt: "2026-12-26T12:00:00.000Z",
  txHash: null, closed: false, next: [],
};
const balances = { networkId: "ab".repeat(32), account: { address: `C${"A".repeat(55)}`, deployed: true, balances: [{ asset: "USDC", atoms: "1000000000" }, { asset: "XLM", atoms: "50000000" }] }, wallets: [] };

type Call = { method: string; url: string; body: Record<string, unknown> | undefined };
let calls: Call[] = [];
/** The stubbed server. `draft` answers the one read of a draft; a payment or a request may be made. */
function server(draft: () => Response | Promise<Response>): Call[] {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    if (call.method === "GET" && url.startsWith("/v1/assistant/drafts/")) return draft();
    if (call.method === "GET" && url === "/v1/me/balances") return json(balances);
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  return calls;
}
const posts = () => calls.filter((c) => c.method !== "GET");
const reads = () => calls.filter((c) => c.url.startsWith("/v1/assistant/drafts/"));
/** An answer that waits until it is let go. */
function held(value: unknown) {
  let release = () => {};
  const promise = new Promise<Response>((done) => { release = () => done(json(value)); });
  return { answer: () => promise, release: () => act(async () => { release(); await promise; }) };
}

const text = () => document.body.textContent!;
const amount = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Amount" });
const coin = (name: "USDC" | "XLM") => screen.getByRole<HTMLInputElement>("radio", { name });
const opened = (path: "send" | "ask", ref = REF) => { location.hash = `#/wallet/${path}?draft=${ref}`; };
const send = (of: PeopleLive = people, toUser: string | null = null) => render(<StrictMode><Send people={of} toUser={toUser} /></StrictMode>);
const ask = (of: PeopleLive = people) => render(<StrictMode><AskForMoney people={of} /></StrictMode>);
const said = (words: string) => waitFor(() => expect(text()).toContain(words));

beforeEach(() => { sessionStorage.clear(); location.hash = ""; });
afterEach(() => { cleanup(); clearPaymentMemory(); vi.unstubAllGlobals(); location.hash = ""; });

describe("the reference in the address", () => {
  it("is a uuid at the end and nothing else", () => {
    expect(draftRefIn(`#/wallet/send?draft=${REF}`)).toBe(REF);
    for (const hash of ["#/wallet/send", "#/wallet/send?draft=12", `#/wallet/send?draft=${REF}&amount=5`, `#/wallet/send?amount=5`]) expect(draftRefIn(hash)).toBeNull();
  });
});

describe("Send, opened from a card", () => {
  it("asks once, fills what was written, shows the words and the person, and sends nothing", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI))));
    const length = history.length;
    send();
    await waitFor(() => expect(amount().value).toBe("12"));
    expect(reads().map((c) => c.url)).toEqual([`/v1/assistant/drafts/${REF}`]);
    expect(coin("USDC").checked).toBe(true);
    for (const words of ["Filled from what you wrote", "You wrote “12”", "You wrote “USDC”", "You wrote “@ravi”", "Ravi Example", "@ravi", "You have never paid them through Sync"]) {
      expect(text(), words).toContain(words);
    }
    // The reference is gone from the address, with no new step in the history.
    expect(location.hash).toBe("#/wallet/send");
    expect(history.length).toBe(length);
    expect(posts()).toEqual([]);
  });

  it("says when you last paid them", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI, "ravi", { lastPaidAt: "2026-12-12T10:00:00.000Z" }))));
    send();
    await said("You last paid them on 12 Dec 2026");
    expect(text()).not.toContain("never paid");
  });

  it("pays only on the person's own press, with the filled values, and the payment remembers it was filled", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI))));
    send();
    await waitFor(() => expect(amount().value).toBe("12"));
    expect(posts()).toEqual([]);
    const fetched = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === "POST" && String(url) === "/v1/payment-intents") {
        calls.push({ method: "POST", url: String(url), body: JSON.parse(init.body as string) });
        return json(made, 201);
      }
      return fetched(url, init);
    });
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    await waitFor(() => expect(askedFor(INTENT)).not.toBeNull());
    expect(posts()[0]!.body).toMatchObject({ kind: "PAYMENT", payee: { type: "PERSON", personId: RAVI }, asset: "USDC", amountAtoms: "120000000" });
    expect(askedFor(INTENT)!.filled).toBe(true);
  });

  it("opens empty with the server's sentence when the draft is over", async () => {
    opened("send");
    server(() => json(gone("PAYMENT", null, "This has been used.")));
    send();
    await said("This has been used.");
    expect(amount().value).toBe("");
    expect(text()).not.toContain("You wrote");
    expect(location.hash).toBe("#/wallet/send");
  });

  it.each([
    ["refuses", () => refusal("RESOURCE_NOT_FOUND", 404)],
    ["fails", () => refusal("INTERNAL", 500)],
    ["answers no such thing", () => json({ ...payment(personFilled(RAVI)), amount: { filled: true, atoms: "12.5", words: "12", source: "WORDS", readAt: null } })],
    ["adds a field", () => json({ ...payment(personFilled(RAVI)), address: "GABC" })],
    ["answers another draft", () => json({ ...payment(personFilled(RAVI)), ref: "0d0f0000-1111-4111-8111-0000000000ff" })],
    ["answers a draft of another kind", () => json(request(personFilled(RAVI)))],
  ] as const)("fills nothing and says so when the server %s", async (_what, reply) => {
    opened("send");
    server(reply);
    send();
    await said("This form could not be filled. Nothing is filled in.");
    expect(amount().value).toBe("");
    expect(text()).not.toContain("Ravi Example");
    expect(location.hash).toBe("#/wallet/send");
  });

  it.each([
    ["typed an amount", async () => { await userEvent.type(amount(), "5"); }],
    ["chose a coin", async () => { await userEvent.click(coin("XLM")); }],
  ] as const)("fills nothing when the person has %s before the answer came", async (_what, does) => {
    opened("send");
    const later = held(payment(personFilled(RAVI)));
    server(later.answer);
    send();
    await said("Reading what you wrote");
    await does();
    const before = { amount: amount().value, xlm: coin("XLM").checked };
    await later.release();
    await said("You had already started, so nothing was filled in.");
    expect({ amount: amount().value, xlm: coin("XLM").checked }).toEqual(before);
    expect(text()).not.toContain("Ravi Example");
  });

  it("does not fill twice: opened again, the server is asked again and says it is used", async () => {
    opened("send");
    let n = 0;
    server(() => json(n++ === 0 ? payment(personFilled(RAVI)) : gone("PAYMENT", null)));
    send();
    await waitFor(() => expect(amount().value).toBe("12"));
    cleanup();
    opened("send");
    send();
    await said("This has been used.");
    expect(amount().value).toBe("");
    expect(reads()).toHaveLength(2);
  });

  it("asks once even when the page is left and drawn again before the answer comes", async () => {
    opened("send");
    const later = held(payment(personFilled(RAVI)));
    server(later.answer);
    send();
    cleanup();
    send();
    await later.release();
    await waitFor(() => expect(amount().value).toBe("12"));
    expect(reads()).toHaveLength(1);
  });

  it("leaves the person empty with the server's sentence, on both steps", async () => {
    opened("send");
    server(() => json(payment({ filled: false, why: "NOT_NAMED", sentence: PERSON_SENTENCE })));
    send();
    await waitFor(() => expect(amount().value).toBe("12"));
    expect(text()).toContain("Only part of this is filled");
    expect(text()).toContain(PERSON_SENTENCE);
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByRole("heading", { name: "To who?" });
    expect(text()).toContain(PERSON_SENTENCE);
    expect(posts()).toEqual([]);
  });

  it("leaves amount and coin empty with the server's sentences", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI), { coin: { filled: false, why: "NOT_NAMED", sentence: COIN_SENTENCE }, amount: { filled: false, why: "NOT_NAMED", sentence: AMOUNT_SENTENCE } })));
    send();
    await said(COIN_SENTENCE);
    expect(text()).toContain(AMOUNT_SENTENCE);
    expect(amount().value).toBe("");
  });

  it("never fills an amount whose coin it did not fill", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI), { coin: { filled: false, why: "UNSURE", sentence: COIN_SENTENCE } })));
    send();
    await said(COIN_SENTENCE);
    expect(amount().value).toBe("");
  });

  it.each([
    ["is no contact", personFilled("77777777-1111-4111-8111-777777777777", "zoe", { name: "Zoe Example" }), people],
    ["no longer has that username", personFilled(RAVI, "ravi_old"), people],
  ] as const)("chooses nobody when the person %s", async (_what, person, of) => {
    opened("send");
    server(() => json(payment(person)));
    send(of);
    await said("You can pay a contact by name.");
    expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
    expect(text()).not.toContain("Ravi Example");
  });

  it("lets the person choose somebody else", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI))));
    send();
    await userEvent.click(await screen.findByRole("button", { name: "Choose someone else" }));
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("button", { name: /Mei Example/ })).toBeTruthy();
    expect(posts()).toEqual([]);
  });

  it("says an amount above the balance is too much, and cuts nothing down", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI), { amount: amountFilled("9000000000", "900") })));
    send();
    await waitFor(() => expect(amount().value).toBe("900"));
    await said("You have 100 USDC");
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    await said("That is more than the 100 USDC you hold.");
    expect(amount().value).toBe("900");
    expect(posts()).toEqual([]);
  });

  it("empties the filled amount when the coin is changed, and keeps a typed one", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI))));
    send();
    await waitFor(() => expect(amount().value).toBe("12"));
    await userEvent.click(coin("XLM"));
    expect(amount().value).toBe("");
    expect(text()).not.toContain("You wrote “12”");
    await userEvent.type(amount(), "3");
    await userEvent.click(coin("USDC"));
    expect(amount().value).toBe("3");
  });

  it("drops the words beside a field once the person changes it", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI))));
    send();
    await waitFor(() => expect(amount().value).toBe("12"));
    await userEvent.type(amount(), "0");
    expect(text()).not.toContain("You wrote “12”");
  });

  it("says what the balance was read for 'all of it'", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI), { amount: { filled: true, atoms: "1000000000", words: "all", source: "BALANCE", readAt: "2026-12-26T11:59:00.000Z" } })));
    send();
    await waitFor(() => expect(amount().value).toBe("100"));
    expect(text()).toContain("You wrote “all”. All of your USDC when this was read");
  });

  it("shows the person's words as text on one line", async () => {
    opened("send");
    server(() => json(payment(personFilled(RAVI, "ravi", { words: "@ravi\u202e\n<i>x</i>" }))));
    send();
    await said("You wrote “@ravi <i>x</i>”");
    expect(document.querySelector("i")).toBeNull();
  });
});

describe("ask for money, opened from a card", () => {
  const request12 = () => json(request(personFilled(RAVI)));
  it("fills the person, coin and amount, and asks only on the person's own press", async () => {
    opened("ask");
    server(request12);
    ask();
    await waitFor(() => expect(amount().value).toBe("12"));
    expect(coin("USDC").checked).toBe(true);
    for (const words of ["Ravi Example", "@ravi", "You have never paid them through Sync", "You wrote “12”"]) expect(text(), words).toContain(words);
    expect(location.hash).toBe("#/wallet/ask");
    expect(posts()).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toMatchObject({ url: `/v1/people/contacts/${RAVI}/payment-requests`, body: { amountAtoms: "120000000", note: null } });
  });

  it("asks nobody until a person is chosen", async () => {
    opened("ask");
    server(() => json(request({ filled: false, why: "SEVERAL", sentence: "More than one person is named. Choose one." })));
    ask();
    await waitFor(() => expect(amount().value).toBe("12"));
    expect(text()).toContain("More than one person is named. Choose one.");
    await userEvent.click(screen.getByRole("button", { name: "Send request" }));
    await said("Choose who to ask.");
    expect(posts()).toEqual([]);
  });

  it("fills nothing over what was typed", async () => {
    opened("ask");
    const later = held(request(personFilled(RAVI)));
    server(later.answer);
    ask();
    await userEvent.type(amount(), "7");
    await later.release();
    await said("You had already started, so nothing was filled in.");
    expect(amount().value).toBe("7");
    expect(screen.getByRole("button", { name: /Ravi Example/ })).toBeTruthy();
  });

  it("opens empty with the server's sentence", async () => {
    opened("ask");
    server(() => json(gone("REQUEST", null, "This has run out.", "ENDED")));
    ask();
    await said("This has run out.");
    expect(amount().value).toBe("");
  });
});
