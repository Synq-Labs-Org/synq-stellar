// @vitest-environment jsdom
/**
 * Part B failure tests: draft forms under go-back, two tabs, coin switching and back, changing person,
 * and late or failing server replies. The review and what is sent must always hold the same figures.
 */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askedFor, clearPaymentMemory } from "../src/lib/asked.ts";
import { setReviewedPools } from "../src/lib/asset-groups-terms.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";
import type { PeopleLive } from "../src/lib/usePeople.ts";
import { AskForMoney } from "../src/views/AskForMoney.tsx";
import { Send } from "../src/views/Send.tsx";
import { asked, click, on, page, RULES, useScreens } from "./asset-groups-screens-kit.tsx";
import { deposit, gone, keep, payment, personFilled, REF, request, ruleField, rules, said } from "./draft-fixtures.ts";
import { GROUP, json, refusal } from "./helpers.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

const REF2 = "0d0f0000-2222-4222-8222-000000000002";
const RAVI = "99999999-1111-4111-8111-999999999999";
const MEI = "88888888-1111-4111-8111-888888888888";
const INTENT = "34".repeat(32);

const contact = (userId: string, username: string, displayName: string) => ({
  userId,
  username,
  displayName,
  photo: null,
  relation: "CONTACT" as const,
  requestId: null,
  chatId: null,
  since: "2026-03-02T10:00:00.000Z",
  sharedGroups: [],
});
const people: PeopleLive = {
  data: {
    contacts: [contact(RAVI, "ravi", "Ravi Example"), contact(MEI, "mei", "Mei Example")],
    incoming: [],
    outgoing: [],
    invitations: [],
    sentInvitations: [],
    blocked: [],
    chats: [],
    unread: { messages: 0, requests: 0 },
    cursor: "0",
  },
  error: null,
  loading: false,
  reload: () => {},
  set: () => {},
  stream: "live",
  listen: () => () => {},
};
const balances = {
  networkId: "ab".repeat(32),
  account: {
    address: `C${"A".repeat(55)}`,
    deployed: true,
    balances: [
      { asset: "USDC", atoms: "1000000000" },
      { asset: "XLM", atoms: "500000000" },
    ],
  },
  wallets: [],
};
const madePayment = (personId: string, asset: string, amountAtoms: string) => ({
  id: INTENT,
  kind: "PAYMENT",
  activatesAccount: false,
  state: "DRAFT",
  reason: null,
  source: { type: "ACCOUNT", address: `C${"A".repeat(55)}` },
  payee: { type: "PERSON", address: `C${"B".repeat(55)}`, personId, groupId: null, name: personId === MEI ? "Mei Example" : "Ravi Example" },
  asset,
  amountAtoms,
  feeMode: asset,
  maxFeeAtoms: "5000000",
  fee: null,
  expiresAt: null,
  createdAt: "2026-12-26T12:00:00.000Z",
  txHash: null,
  closed: false,
  next: [],
});

type Call = { method: string; url: string; body: Record<string, unknown> | undefined };
let calls: Call[] = [];

function stubWalletServer(draft: (url: string) => Response | Promise<Response>) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const call = { method: init.method ?? "GET", url: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    if (call.method === "GET" && call.url.startsWith("/v1/assistant/drafts/")) return draft(call.url);
    if (call.method === "GET" && call.url === "/v1/me/balances") return json(balances);
    if (call.method === "POST" && call.url === "/v1/payment-intents") {
      return json(
        madePayment(
          (call.body!.payee as { personId: string }).personId,
          call.body!.asset as string,
          call.body!.amountAtoms as string,
        ),
        201,
      );
    }
    if (call.method === "POST" && call.url.includes("/payment-requests")) {
      return json({ id: "req-1" }, 201);
    }
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const amountInput = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Amount" });
const coinRadio = (name: "USDC" | "XLM") => screen.getByRole<HTMLInputElement>("radio", { name });
const bodyText = () => document.body.textContent!;
const posts = () => calls.filter((c) => c.method === "POST");

describe("Part B (wallet forms): Send and AskForMoney", () => {
  beforeEach(() => { sessionStorage.clear(); location.hash = ""; });
  afterEach(() => { cleanup(); clearPaymentMemory(); vi.unstubAllGlobals(); location.hash = ""; });

  it("Send: changing coin and back clears filled amount, go back keeps edits, and sends the edited person and amount", async () => {
    location.hash = `#/wallet/send?draft=${REF}`;
    stubWalletServer(() => json(payment(personFilled(RAVI))));
    render(<StrictMode><Send people={people} toUser={null} /></StrictMode>);
    await waitFor(() => expect(amountInput().value).toBe("12"));

    // Change coin USDC -> XLM -> USDC: amount clears and must not reappear.
    await userEvent.click(coinRadio("XLM"));
    expect(amountInput().value).toBe("");
    await userEvent.click(coinRadio("USDC"));
    expect(amountInput().value).toBe("");

    // Switch person to Mei, continue to step 2, then go back and change amount to 25.
    await userEvent.click(screen.getByRole("button", { name: "Choose someone else" }));
    await userEvent.type(amountInput(), "20");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByRole("heading", { name: "To who?" });
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("heading", { name: "How much?" });
    await userEvent.clear(amountInput());
    await userEvent.type(amountInput(), "25");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByRole("heading", { name: "To who?" });
    await userEvent.click(screen.getByRole("button", { name: /Mei Example/ }));

    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toMatchObject({
      kind: "PAYMENT",
      payee: { type: "PERSON", personId: MEI },
      asset: "USDC",
      amountAtoms: "250000000",
    });
    expect(askedFor(INTENT)).toMatchObject({ personId: MEI, asset: "USDC", atoms: "250000000" });
    expect(askedFor(INTENT)?.filled).toBeUndefined();
  });

  it("Send: two tabs opening the same action draft leaves the second empty", async () => {
    let opens = 0;
    stubWalletServer(() => json(opens++ === 0 ? payment(personFilled(RAVI)) : gone("PAYMENT", null, "This has been used.")));

    location.hash = `#/wallet/send?draft=${REF}`;
    render(<StrictMode><Send people={people} toUser={null} /></StrictMode>);
    await waitFor(() => expect(amountInput().value).toBe("12"));
    cleanup();

    location.hash = `#/wallet/send?draft=${REF}`;
    render(<StrictMode><Send people={people} toUser={null} /></StrictMode>);
    await waitFor(() => expect(bodyText()).toContain("This has been used."));
    expect(amountInput().value).toBe("");
    expect(posts()).toEqual([]);
  });

  it("Send: a late answer from an older draft ref never fills a newer draft's form", async () => {
    const first = deferred<Response>();
    const second = json(payment(personFilled(MEI, "mei", { name: "Mei Example" }), { ref: REF2, amount: { filled: true, atoms: "70000000", words: "7", source: "WORDS", readAt: null } }));
    stubWalletServer((url) => (url.endsWith(REF) ? first.promise : second));

    location.hash = `#/wallet/send?draft=${REF}`;
    render(<StrictMode><Send people={people} toUser={null} /></StrictMode>);
    await waitFor(() => expect(bodyText()).toContain("Reading what you wrote"));

    await act(async () => {
      location.hash = `#/wallet/send?draft=${REF2}`;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => expect(amountInput().value).toBe("7"));
    expect(bodyText()).toContain("Mei Example");

    await act(async () => {
      first.resolve(json(payment(personFilled(RAVI))));
      await first.promise;
    });
    expect(amountInput().value).toBe("7");
    expect(bodyText()).toContain("Mei Example");
    expect(bodyText()).not.toContain("Ravi Example");
  });

  it("Send: a failed draft read leaves the form empty and sends only what the person typed", async () => {
    location.hash = `#/wallet/send?draft=${REF}`;
    stubWalletServer(() => refusal("INTERNAL", 500));
    render(<StrictMode><Send people={people} toUser={null} /></StrictMode>);
    await waitFor(() => expect(bodyText()).toContain("This form could not be filled. Nothing is filled in."));

    await userEvent.click(coinRadio("XLM"));
    await userEvent.type(amountInput(), "9");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await userEvent.click(await screen.findByRole("button", { name: /Mei Example/ }));

    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toMatchObject({ payee: { personId: MEI }, asset: "XLM", amountAtoms: "90000000" });
    expect(askedFor(INTENT)?.filled).toBeUndefined();
  });

  it("AskForMoney: changing coin and back refuses empty amount, and switching person sends to the new person", async () => {
    location.hash = `#/wallet/ask?draft=${REF}`;
    stubWalletServer(() => json(request(personFilled(RAVI))));
    render(<StrictMode><AskForMoney people={people} /></StrictMode>);
    await waitFor(() => expect(amountInput().value).toBe("12"));

    await userEvent.click(coinRadio("XLM"));
    expect(amountInput().value).toBe("");
    await userEvent.click(coinRadio("USDC"));
    expect(amountInput().value).toBe("");

    await userEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(posts()).toEqual([]);

    await userEvent.type(amountInput(), "7");
    await userEvent.click(screen.getByRole("button", { name: "Choose someone else" }));
    await userEvent.click(await screen.findByRole("button", { name: /Mei Example/ }));
    await userEvent.click(screen.getByRole("button", { name: "Send request" }));

    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toMatchObject({
      url: `/v1/people/contacts/${MEI}/payment-requests`,
      body: { assetId: ASSET_IDS.USDC, amountAtoms: "70000000" },
    });
  });

  it("AskForMoney: a late server answer after choosing another person and typing never overwrites either", async () => {
    const later = deferred<Response>();
    location.hash = `#/wallet/ask?draft=${REF}`;
    stubWalletServer(() => later.promise);
    render(<StrictMode><AskForMoney people={people} /></StrictMode>);

    await userEvent.click(await screen.findByRole("button", { name: /Mei Example/ }));
    await userEvent.type(amountInput(), "4");
    await act(async () => {
      later.resolve(json(request(personFilled(RAVI))));
      await later.promise;
    });
    await waitFor(() => expect(bodyText()).toContain("You had already started, so nothing was filled in."));
    await userEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    // RequestForm defaults to XLM when no draft was applied.
    expect(posts()[0]).toMatchObject({
      url: `/v1/people/contacts/${MEI}/payment-requests`,
      body: { assetId: ASSET_IDS.XLM, amountAtoms: "40000000" },
    });
  });

  it("Send: keeping the filled person but changing the amount sends the edited amount", async () => {
    location.hash = `#/wallet/send?draft=${REF}`;
    stubWalletServer(() => json(payment(personFilled(RAVI))));
    render(<StrictMode><Send people={people} toUser={null} /></StrictMode>);
    await waitFor(() => expect(amountInput().value).toBe("12"));

    await userEvent.clear(amountInput());
    await userEvent.type(amountInput(), "99");
    await userEvent.click(screen.getByRole("button", { name: "Review" }));

    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toMatchObject({
      kind: "PAYMENT",
      payee: { type: "PERSON", personId: RAVI },
      asset: "USDC",
      amountAtoms: "990000000",
    });
    expect(askedFor(INTENT)).toMatchObject({ personId: RAVI, asset: "USDC", atoms: "990000000" });
  });
});

describe("Part B (group forms): AddMoney and RulesForm", () => {
  useScreens();
  afterEach(() => { setReviewedPools(null); });

  const DRAFTS = /\/v1\/assistant\/drafts\//;

  it("AddMoney: going back from review and editing sends the edited amounts and drops the filled label", async () => {
    on("GET", DRAFTS, () => json(deposit(GROUP)));
    location.hash = `#/g/${GROUP}/funding?draft=${REF}`;
    page("add");

    const usdc = await screen.findByRole<HTMLInputElement>("textbox", { name: "USDC, at most" });
    const xlm = screen.getByRole<HTMLInputElement>("textbox", { name: "XLM, at most" });
    await waitFor(() => expect(usdc.value).toBe("50"));
    await click("Fill in the XLM that goes with it");
    expect(xlm.value).toBe("200");

    // Mixed group has a 2-step flow: Continue -> understand share -> Review.
    await click("Continue");
    const box = await screen.findByRole("checkbox");
    await userEvent.click(box);
    await waitFor(() => expect(screen.getByRole("button", { name: "Review" }).hasAttribute("disabled")).toBe(false));
    await click("Review");
    await waitFor(() => expect(bodyText()).toContain("50 USDC"));
    expect(bodyText()).toContain("200 XLM");

    // Go back from Review -> share step -> amount step, edit USDC to 25 (XLM follows to 100).
    await click("Back");
    await click("Back");
    const usdc2 = await screen.findByRole<HTMLInputElement>("textbox", { name: "USDC, at most" });
    await userEvent.clear(usdc2);
    await userEvent.type(usdc2, "25");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "XLM, at most" }).value).toBe("100");
    await click("Continue");
    const box2 = await screen.findByRole("checkbox");
    if (!(box2 as HTMLInputElement).checked) await userEvent.click(box2);
    await waitFor(() => expect(screen.getByRole("button", { name: "Review" }).hasAttribute("disabled")).toBe(false));
    await click("Review");
    await waitFor(() => expect(bodyText()).toContain("25 USDC"));
    expect(bodyText()).toContain("100 XLM");
    expect(bodyText()).not.toContain("Filled fromwhat you wrote");
  });

  it("AddMoney: two tabs opening the same deposit draft leaves the second empty", async () => {
    let opens = 0;
    on("GET", DRAFTS, () => json(opens++ === 0 ? deposit(GROUP) : gone("DEPOSIT", GROUP, "This has been used.")));

    location.hash = `#/g/${GROUP}/funding?draft=${REF}`;
    page("add", { mode: "USDC_ONLY", assets: [{ asset: "USDC", contract: "C" + "U".repeat(55) }] });
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Amount in USDC" }).value).toBe("50"));
    cleanup();

    location.hash = `#/g/${GROUP}/funding?draft=${REF}`;
    page("add", { mode: "USDC_ONLY", assets: [{ asset: "USDC", contract: "C" + "U".repeat(55) }] });
    await waitFor(() => expect(bodyText()).toContain("This has been used."));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Amount in USDC" }).value).toBe("");
  });

  it("AddMoney: a failed draft read opens empty and reviews only what the person typed", async () => {
    on("GET", DRAFTS, () => refusal("INTERNAL", 500));
    location.hash = `#/g/${GROUP}/funding?draft=${REF}`;
    page("add", { mode: "USDC_ONLY", assets: [{ asset: "USDC", contract: "C" + "U".repeat(55) }] });

    await waitFor(() => expect(bodyText()).toContain("This form could not be filled. Nothing is filled in."));
    const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Amount in USDC" });
    expect(input.value).toBe("");
    await userEvent.type(input, "10");
    await waitFor(() => expect(screen.getByRole("button", { name: "Review" }).hasAttribute("disabled")).toBe(false));
    await click("Review");
    await waitFor(() => expect(bodyText()).toContain("10 USDC"));
    expect(bodyText()).not.toContain("Filled from");
  });

  it("RulesForm: switching coins and back preserves filled USDC value in the proposal count", async () => {
    on("GET", DRAFTS, () => json(rules(GROUP, RULES, [ruleField(keep(3000), [said("keep 30% in cash")])], [keep(3000)])));
    location.hash = `#/g/${GROUP}/mandate?draft=${REF}`;
    page("rules");

    await waitFor(() => expect(bodyText()).toContain("You wrote “keep 30% in cash”"));
    await click("XLM");
    await click("USDC");
    const keptRow = within(screen.getByRole("list", { name: "What the agent may do with USDC" })).getByText("Always keep in cash").closest("li")!;
    expect(keptRow.textContent).toContain("30%");
    expect(document.querySelector<HTMLButtonElement>('.rules-actions button[type="submit"]')!.textContent).toBe("1 change");
    expect(asked.filter((a) => a.method !== "GET")).toEqual([]);
  });

  it("RulesForm: late draft answer after a person started typing fills nothing", async () => {
    const later = deferred<Response>();
    on("GET", DRAFTS, () => later.promise);
    location.hash = `#/g/${GROUP}/mandate?draft=${REF}`;
    page("rules");

    await waitFor(() => expect(bodyText()).toContain("Reading what you wrote"));
    const cashButton = within(screen.getByRole("list", { name: "What the agent may do with USDC" })).getByRole("button", { name: /Always keep in cash/ });
    await userEvent.click(cashButton);
    const input = screen.getByRole<HTMLInputElement>("textbox", { name: /Always keep in cash|Cash|Percent/i });
    await userEvent.clear(input);
    await userEvent.type(input, "42");

    await act(async () => {
      later.resolve(json(rules(GROUP, RULES, [ruleField(keep(3000), [said("keep 30% in cash")])], [keep(3000)])));
      await later.promise;
    });
    await waitFor(() => expect(bodyText()).toContain("You had already started, so nothing was filled in."));
    expect(input.value).toBe("42");
  });
});
