// @vitest-environment jsdom
/**
 * LOCAL_UNIT. The server is a stub, and the wallet and passkey are SIMULATED: no extension, authenticator or network
 * takes part, so nothing here is evidence of either.
 */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { PaymentDto } from "@sync-stellar/schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import { clearPaymentMemory, remember } from "../src/lib/asked.ts";
import { rememberSent } from "../src/lib/payments.ts";
import { setPaymentPins } from "../src/lib/pins.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { toBase64Url } from "../src/lib/signing.ts";
import type { PeopleLive } from "../src/lib/usePeople.ts";
import { setWalletLoader, WalletError, type WalletAdapter } from "../src/lib/walletAdapter.ts";
import { PaymentView } from "../src/views/Payment.tsx";
import { Send } from "../src/views/Send.tsx";
import { Wallet } from "../src/views/Wallet.tsx";
import { Wallets } from "../src/views/Wallets.tsx";
import { json, refusal, TX } from "./helpers.ts";
import { nodeAt, nodeSilent } from "./ledger-fixture.ts";
import { CREDENTIAL, FRIEND, MEMBER, PERSON, PINS, WALLET, world } from "./payment-fixtures.ts";

// The server packages the fixtures are built from open the database migrations on import, which a browser-like run cannot.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));

// In a browser-like run bytes come from two realms, and the Stellar SDK accepts only one: use Node's for both.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

type Call = { method: string; url: string; body: Record<string, unknown> | undefined; key: string | undefined };
type Answer = (call: Call) => Response | Promise<Response> | undefined;
const balances = { networkId: "ab".repeat(32), account: { address: MEMBER, deployed: true, balances: [{ asset: "XLM", atoms: "1000000000" }, { asset: "USDC", atoms: "170141183460469231731687303715884105727" }] }, wallets: [] };
const receive = { status: "READY", address: MEMBER, reason: null, networkId: "ab".repeat(32), assets: ["XLM", "USDC"] };

/** Answers by route; anything not given is a service this server does not have. */
function server(table: Record<string, Answer>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : undefined, key: (init.headers as Record<string, string>)["idempotency-key"] };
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

const people: PeopleLive = {
  data: { contacts: [{ userId: PERSON, username: "ravi", displayName: "Ravi Example", photo: null, relation: "CONTACT", requestId: null, chatId: null }], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "0" },
  error: null, loading: false, reload: () => {}, set: () => {}, stream: "live", listen: () => () => {},
};
const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
const text = () => document.body.textContent!;

/** A simulated passkey: it records what it was asked to sign. */
function passkey(answer: () => Promise<unknown> = async () => {
  const bytes = new Uint8Array([1, 2]).buffer;
  return { rawId: bytes, response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes } };
}) {
  const get = vi.fn<(options: { publicKey: { challenge: Uint8Array } }) => Promise<unknown>>(() => answer());
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", { value: { get }, configurable: true });
  return get;
}

/** A payment this tab started, as the server would have it. */
function started(made: ReturnType<typeof world>, over: Partial<PaymentDto> = {}): PaymentDto {
  const expiresAt = new Date(Date.now() + 100_000).toISOString();
  remember(made.payment.id, made.asked);
  return { ...made.payment, expiresAt, ...over };
}

beforeEach(() => { sessionStorage.clear(); setPaymentPins(PINS); nodeAt(); });
afterEach(() => { cleanup(); clearPaymentMemory(); vi.unstubAllGlobals(); vi.restoreAllMocks(); location.hash = ""; });

describe("the wallet page", () => {
  it("says payments and receiving are unavailable and shows no balance, address or send button", async () => {
    server({});
    render(<Wallet />);
    await screen.findByText(/Balances and payments are unavailable/);
    expect(await screen.findByText(/Receiving is not available/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Send" })).toBeNull();
    expect(screen.queryByRole("img", { name: /QR/ })).toBeNull();
  });

  it("shows each asset apart, a huge amount whole, and the address with its code once the server checked it", async () => {
    server({ "GET /v1/me/balances": () => json(balances), "GET /v1/me/receive": () => json(receive), "GET /v1/payment-intents": () => json({ payments: [] }) });
    render(<Wallet />);
    await screen.findByText("17,014,118,346,046,923,173,168,730,371,588.4105727");
    expect(screen.getByText("100")).toBeTruthy();
    expect(text()).not.toMatch(/total balance/i);
    await click("Add money");
    expect(await screen.findByRole("img", { name: `QR code of your address ${MEMBER}` })).toBeTruthy();
    expect(document.querySelector(".activity-row")).toBeNull();
    expect(text()).not.toContain("Activate your account");
  });

  it("never shows an unread balance as zero, or an address the server withholds", async () => {
    server({
      "GET /v1/me/balances": () => json({ ...balances, account: { ...balances.account, balances: null } }),
      "GET /v1/me/receive": () => json({ ...receive, status: "UNAVAILABLE", address: null }),
    });
    render(<Wallet />);
    await screen.findByText("These balances could not be read.");
    await click("Add money");
    expect(await screen.findByText("No address to receive at just now.")).toBeTruthy();
    expect(document.querySelector(".balances")).toBeNull();
    expect(screen.queryByRole("img", { name: /QR/ })).toBeNull();
  });

  it("says before the account exists what activating costs, who pays and that nothing was spent", async () => {
    server({
      "GET /v1/me/balances": () => json({ ...balances, account: { address: MEMBER, deployed: false, balances: [] } }),
      "GET /v1/me/receive": () => json({ ...receive, status: "NOT_DEPLOYED" }),
      "GET /v1/me/activation": () => json({ status: "GRANTED", grant: { source: "TESTNET_BUDGET", maxFeeStroops: "2500000", expiresAt: new Date(Date.now() + 9e6).toISOString() }, payWithFirstPayment: true }),
      "POST /v1/me/activation": () => json({ status: "PENDING", address: MEMBER, txHash: null }),
    });
    render(<Wallet />);
    await screen.findByText("At most 0.25 XLM");
    await click("Add money");
    await screen.findByText(/this will be its address/);
    expect(text()).toContain("The test budget pays. Nothing is taken from you.");
    expect(text()).toContain("Nothing has been spent for you until now");
    expect(text()).toContain("this will be its address");
    await click("Create my account");
    await screen.findByText(/It is being created/);
    expect(text()).not.toMatch(/account created\b/i);
  });

  it("offers a failed read again and keeps no old balance", async () => {
    let fail = true;
    server({ "GET /v1/me/balances": () => (fail ? refusal("READ_UNAVAILABLE", 503) : json(balances)) });
    render(<Wallet />);
    await screen.findByText(/The network could not be read/);
    fail = false;
    await click("Refresh");
    await screen.findByText("100");
  });
});

describe("sending", () => {
  const amount = async (typed: string) => {
    await userEvent.click(screen.getByLabelText("XLM"));
    await userEvent.clear(screen.getByLabelText("Amount"));
    await userEvent.type(screen.getByLabelText("Amount"), typed);
  };
  const ravi = () => click(/Ravi Example/);

  it("refuses an amount it cannot send without asking the server", async () => {
    const calls = server({ "GET /v1/me/balances": () => json(balances) });
    render(<Send people={people} toUser={null} />);
    await userEvent.click(screen.getByLabelText("XLM"));
    await screen.findByText(/You have 100 XLM/);
    for (const [typed, said] of [["1.00000001", /at most 7 decimals/], ["0", /more than zero/], ["1000", /more than the 100 XLM you hold/]] as const) {
      await amount(typed);
      await click("Continue");
      expect(screen.getByRole("alert").textContent).toMatch(said);
    }
    expect(screen.queryByRole("button", { name: /Ravi Example/ })).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("keeps one key for one payment while no answer comes, then opens the quoted payment", async () => {
    let lose = true;
    const made = world();
    const quoted = { ...made.payment, asset: "XLM" as const, next: ["QUOTE" as const], state: "DRAFT" as const, fee: null };
    const calls = server({
      "GET /v1/me/balances": () => json(balances),
      "POST /v1/payment-intents": () => { if (lose) { lose = false; throw new TypeError("offline"); } return json(quoted); },
      "POST /v1/payment-intents/.*/quote": () => json(made.payment),
    });
    render(<Send people={people} toUser={null} />);
    await amount("5");
    await click("Continue");
    await ravi();
    await screen.findByText(/No response from the server/);
    await ravi();
    await waitFor(() => expect(location.hash).toBe(`#/wallet/payments/${made.payment.id}`));
    const created = calls.filter((c) => c.url === "/v1/payment-intents" && c.method === "POST");
    expect(created).toHaveLength(2);
    expect(created[0]!.key).toBe(created[1]!.key);
    expect(created[1]!.body).toEqual({ kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: PERSON }, asset: "XLM", amountAtoms: "50000000", feeMode: "XLM", maxFeeAtoms: "10000000" });
  });

  it.each([["XLM", "1000000000", "0"], ["USDC", "0", "50000000"]] as const)("starts on %s when it is the only coin held", async (coin, xlm, usdc) => {
    server({ "GET /v1/me/balances": () => json({ ...balances, account: { ...balances.account, balances: [{ asset: "XLM", atoms: xlm }, { asset: "USDC", atoms: usdc }] } }) });
    render(<Send people={people} toUser={null} />);
    await screen.findByText(new RegExp(`You have .* ${coin}`));
    expect((screen.getByLabelText(coin) as HTMLInputElement).checked).toBe(true);
  });

  it("asks how much first, then who, and keeps what was typed when going back", async () => {
    const calls = server({ "GET /v1/me/balances": () => json(balances) });
    render(<Send people={people} toUser={null} />);
    await click("Continue");
    expect(screen.getByRole("alert").textContent).toMatch(/Enter an amount/);
    await amount("5");
    await click("Continue");
    expect(screen.getByRole("heading", { level: 1, name: "To who?" })).toBe(document.activeElement);
    await click("Next");
    expect(screen.getByRole("alert").textContent).toBe("Choose who to send to.");
    await click("Back");
    expect((screen.getByLabelText("Amount") as HTMLInputElement).value).toBe("5");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("asks only the amount when the page is for one contact", async () => {
    server({ "GET /v1/me/balances": () => json(balances) });
    render(<Send people={people} toUser={PERSON} />);
    expect(text()).toContain("To Ravi Example (@ravi)");
    expect(screen.getByRole("button", { name: "Review" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("keeps the warning about a wrong address before the address can be used", async () => {
    server({ "GET /v1/me/balances": () => json(balances) });
    render(<Send people={people} toUser={null} />);
    await amount("5");
    await click("Continue");
    expect(screen.getByText(/money sent to a wrong address does not come back/)
      .compareDocumentPosition(screen.getByRole("button", { name: "Next" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Or a Stellar address or username"), "GABC1234567890ABCDEFGHIJ");
    await click("Next");
    expect(screen.getByRole("alert").textContent).toBe("A Stellar address is 56 characters and starts with G or C.");
  });

  it("does not pay a username that is not a contact", async () => {
    const calls = server({ "GET /v1/me/balances": () => json(balances), "GET /v1/people/find": () => json({ person: { userId: PERSON, username: "zoe", displayName: "Zoe", photo: null, relation: "NONE", requestId: null, chatId: null } }) });
    render(<Send people={people} toUser={null} />);
    await amount("5");
    await click("Continue");
    await userEvent.type(screen.getByLabelText("Or a Stellar address or username"), "zoe");
    await click("Next");
    await screen.findByText(/You can pay a contact by name/);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });
});

describe("approving", () => {
  function approval(over: Partial<PaymentDto> = {}, extra: Record<string, Answer> = {}) {
    const made = world();
    let payment = started(made, over);
    const payload = () => ({ ...made.payload, expiresAt: payment.expiresAt!, signers: made.payload.signers.map((s) => ("expiresAt" in s ? { ...s, expiresAt: payment.expiresAt! } : s)) });
    const calls = server({
      "GET /v1/payment-intents/[0-9a-f]+": () => json(payment),
      "GET /v1/payment-intents": () => json({ payments: [payment] }),
      "GET /v1/me/balances": () => json(balances),
      "POST /v1/payment-intents/.*/signing-payload": () => json(payload()),
      ...extra,
    });
    return { made, calls, set: (next: Partial<PaymentDto>) => { payment = { ...payment, ...next }; return payment; } };
  }
  const approve = async () => {
    const button = await screen.findByRole("button", { name: "Approve with passkey" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(button);
  };

  it("says who and how much once more where a card filled them, and not otherwise", async () => {
    const note = "Filled from what you wrote. Check who and how much.";
    const flow = approval();
    const by = render(<PaymentView id={flow.made.payment.id} />);
    await screen.findByRole("button", { name: "Approve with passkey" });
    expect(text()).not.toContain(note);
    by.unmount();
    remember(flow.made.payment.id, { ...flow.made.asked, filled: true });
    render(<PaymentView id={flow.made.payment.id} />);
    expect(await screen.findByText(note)).toBeTruthy();
  });

  it("asks again for the member's other passkey when chosen, and signs with that one", async () => {
    const asked = passkey();
    const other = Buffer.alloc(16, 2).toString("base64url");
    const flow = approval({}, {
      "GET /v1/account/passkeys": () => json({ smartAccount: MEMBER, change: null, passkeys: [CREDENTIAL, other].map((credentialId, i) => ({
        credentialId, role: i ? "RECOVERY" : "OWNER", active: true, kind: "EMULATOR", publicKey: "BA", ruleId: i, removed: false, current: !i, addable: false,
      })) }),
      "POST /v1/payment-intents/.*/signing-payload": (call) => {
        const id = (call.body?.credentialId as string | undefined) ?? CREDENTIAL;
        const at = flow.set({}).expiresAt!;
        return json({ ...flow.made.payload, expiresAt: at, signers: flow.made.payload.signers.map((s) => (s.type === "PASSKEY"
          ? { ...s, expiresAt: at, credentialId: id, publicKey: { ...s.publicKey, allowCredentials: [{ type: "public-key", id }] } } : s)) });
      },
      "POST /v1/payment-intents/.*/authorizations": () => new Promise<Response>(() => {}),
    });
    render(<PaymentView id={flow.made.payment.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Use another passkey" }));
    await waitFor(() => expect(flow.calls.some((c) => c.body?.credentialId === other)).toBe(true));
    await approve();
    await waitFor(() => expect(asked).toHaveBeenCalled());
    const given = asked.mock.calls[0]![0] as unknown as { publicKey: { allowCredentials: { id: Uint8Array }[] } };
    expect(given.publicKey.allowCredentials.map((c) => toBase64Url(new Uint8Array(c.id)))).toEqual([other]);
  });

  it("keeps the memory of an approval on its way while the server still reads it as not approved", async () => {
    passkey();
    // The server takes its time: meanwhile the list it serves still reads not approved.
    const flow = approval({ state: "AWAITING_SIGNATURE" }, { "POST /v1/payment-intents/.*/authorizations": () => new Promise<Response>(() => {}) });
    const first = render(<PaymentView id={flow.made.payment.id} />);
    await approve();
    const lists = () => flow.calls.filter((c) => c.method === "GET" && c.url === "/v1/payment-intents").length;
    const before = lists();
    await waitFor(() => expect(lists()).toBeGreaterThan(before), { timeout: 6000 });
    await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
    // A reload now must not offer a second approval, nor say that nothing was sent.
    first.unmount();
    render(<PaymentView id={flow.made.payment.id} />);
    await screen.findByText("May still go through");
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel this payment" })).toBeNull();
    expect(text()).not.toContain("Nothing has been sent");
  }, 15_000);

  it("does not let another payment to the same account be approved while an earlier approval is on its way", async () => {
    passkey();
    const flow = approval();
    const other = { ...flow.made.payment, id: "cd".repeat(32), state: "AWAITING_SIGNATURE" as const, closed: false };
    rememberSent({ id: other.id, to: flow.made.payment.payee.address, liveUntil: new Date(Date.now() + 100_000).toISOString() });
    // The list reads it as not approved, as it does until the approval arrives.
    const served = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) =>
      url.split("?")[0] === "/v1/payment-intents" && (init.method ?? "GET") === "GET" ? json({ payments: [other] }) : served(url, init)));
    render(<PaymentView id={flow.made.payment.id} />);
    await screen.findByText("Covered by your signature");
    await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
    expect(screen.getByText(/An earlier payment to this account is not settled/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Approve with passkey" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows what is signed and what is not, signs the digest of the entry, and claims no success", async () => {
    const get = passkey();
    const flow = approval({}, {
      "POST /v1/payment-intents/.*/authorizations": () => json(flow.set({ state: "SIGNED", next: ["SUBMIT"] })),
      "POST /v1/payment-intents/.*/submit": () => json(flow.set({ state: "SUBMITTED", next: [], txHash: TX })),
    });
    render(<PaymentView id={flow.made.payment.id} />);
    await screen.findByText("Covered by your signature");
    expect(screen.getByText("Not signed")).toBeTruthy();
    expect(screen.getByText("Price valid until").nextElementSibling!.textContent).toMatch(/^2026-12-23 12:02:00 UTC not signed$/);
    expect(screen.getByText("Total leaving").nextElementSibling!.textContent).toBe("5.0025 USDC");
    await approve();
    await screen.findByText("Pending");
    expect(toBase64Url(get.mock.calls[0]![0].publicKey.challenge)).toBe((flow.made.payload.signers[0] as unknown as { publicKey: { challenge: string } }).publicKey.challenge);
    const sent = flow.calls.find((c) => c.url.endsWith("/authorizations"))!.body!;
    expect(sent.signatures).toEqual([{ address: MEMBER, passkey: { credentialId: "AQI", clientDataJSON: "AQI", authenticatorData: "AQI", signature: "AQI" } }]);
    expect(screen.queryByText("Confirmed", { exact: true })).toBeNull();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("never prompts when this build has no pinned contracts", async () => {
    setPaymentPins(null);
    const get = passkey();
    const flow = approval();
    render(<PaymentView id={flow.made.payment.id} />);
    await screen.findByText("Signing is blocked.");
    expect(text()).toContain("signs nothing");
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(text()).not.toContain("Covered by your signature");
    expect(get).not.toHaveBeenCalled();
  });

  it("keeps the exact details folded once they match, with the button above them", async () => {
    passkey();
    const flow = approval();
    render(<PaymentView id={flow.made.payment.id} />);
    const summary = await screen.findByText("Checked: matches what you entered");
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    const button = screen.getByRole("button", { name: "Approve with passkey" });
    expect(button.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(details.textContent).toContain(flow.made.payment.id);
  });

  it("opens the details by itself, puts the reason first and offers no button when the entry says otherwise", async () => {
    const get = passkey();
    const other = world("pay", { root: (root) => ({ ...root, fn: "drain" }) });
    const made = world();
    const flow = approval({}, { "POST /v1/payment-intents/.*/signing-payload": () => json({ ...other.payload, expiresAt: flow.set({}).expiresAt, signers: other.payload.signers.map((signer) => ("expiresAt" in signer ? { ...signer, expiresAt: flow.set({}).expiresAt } : signer)) }) });
    expect(made.payment.id).toBe(flow.made.payment.id);
    render(<PaymentView id={flow.made.payment.id} />);
    const reason = await screen.findByText("Signing is blocked.");
    const details = (await screen.findByText("What the request to sign says")).closest("details")!;
    expect(details.open).toBe(true);
    expect(details.textContent).toContain("drain on ");
    expect(reason.compareDocumentPosition(screen.getByText("Total leaving")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("does not offer to approve a payment this tab did not start", async () => {
    const made = world();
    server({ "GET /v1/payment-intents/[0-9a-f]+": () => json(made.payment) });
    render(<PaymentView id={made.payment.id} />);
    await screen.findByText(/started in another tab/);
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("asks for no second approval while an earlier payment to the same account can still land", async () => {
    const get = passkey();
    const flow = approval();
    rememberSent({ id: "f".repeat(64), to: FRIEND, liveUntil: new Date(Date.now() + 60_000).toISOString() });
    render(<PaymentView id={flow.made.payment.id} />);
    await screen.findByText(/Paying again now could pay twice/);
    expect(text()).toMatch(/can be used for \d+ seconds more/);
    await screen.findByText("Covered by your signature");
    expect((screen.getByRole("button", { name: "Approve with passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });

  it("after a lost answer says it may still go through and asks again only about the same approval", async () => {
    const get = passkey();
    let lose = true;
    const flow = approval({}, {
      "POST /v1/payment-intents/.*/authorizations": () => { if (lose) { lose = false; throw new TypeError("offline"); } return refusal("PAYMENT_STATE", 409); },
      "POST /v1/payment-intents/.*/submit": () => json(flow.set({ state: "SUBMITTED", next: [] })),
    });
    const page = render(<PaymentView id={flow.made.payment.id} />);
    await approve();
    await screen.findByText(/did not confirm what happened/);
    // The app around the page renders again on its own; what is known about the lost answer must stay.
    page.rerender(<PaymentView id={flow.made.payment.id} />);
    expect(text()).toContain("did not confirm what happened");
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    expect(screen.queryByRole("button", { name: /pay again|try again/i })).toBeNull();
    await click("Ask for the result of this same payment");
    await screen.findByText("Pending");
    expect(get).toHaveBeenCalledTimes(1);
    const sent = flow.calls.filter((c) => c.url.endsWith("/authorizations"));
    expect(sent[0]!.body).toEqual(sent[1]!.body);
  });

  it.each([
    ["SIGNED", "already approved in another tab"],
    ["AWAITING_SIGNATURE", "The passkey could not be verified"],
  ] as const)("when its passkey answer is turned down and the payment then reads %s, says so truthfully", async (state, words) => {
    passkey();
    const flow = approval({}, {
      "POST /v1/payment-intents/.*/authorizations": () => { flow.set({ state }); return refusal("AUTH_FAILED", 401); },
    });
    render(<PaymentView id={flow.made.payment.id} />);
    await approve();
    await screen.findByText(new RegExp(words), undefined, { timeout: 8000 });
    expect(text().includes("another tab or window")).toBe(state === "SIGNED");
    expect(flow.calls.some((c) => c.url.endsWith("/submit"))).toBe(false);
  }, 15_000);

  it("shows a still-unsettled earlier attempt as calmly checking, with no way to pay again", async () => {
    passkey();
    const flow = approval({}, {
      "POST /v1/payment-intents/.*/authorizations": () => json(flow.set({ state: "AWAITING_SIGNATURE" })),
      "POST /v1/payment-intents/.*/submit": () => refusal("PAYMENT_PENDING", 409),
    });
    render(<PaymentView id={flow.made.payment.id} />);
    await approve();
    await screen.findByText("May still go through");
    expect(text()).toContain("Still checking");
    expect(screen.queryByRole("button", { name: /Approve|Cancel/ })).toBeNull();
  });

  it("says nothing was sent when the passkey prompt is dismissed", async () => {
    passkey(async () => null);
    const flow = approval();
    render(<PaymentView id={flow.made.payment.id} />);
    await approve();
    await screen.findByText(/cancelled or timed out. Nothing was sent/);
    expect(flow.calls.some((c) => c.url.endsWith("/authorizations"))).toBe(false);
  });
});

/** The receipt the server would write for this payment, confirmed in transaction TX. */
function receiptOf(payment: PaymentDto, over: object = {}) {
  return {
    id: "66666666-1111-4111-8111-666666666666", direction: "SENT", personId: PERSON, assetId: ASSET_IDS[payment.asset], amountAtoms: payment.amountAtoms,
    ownAddress: payment.source.address, toAddress: payment.payee.address, fee: { assetId: ASSET_IDS[payment.fee!.asset], atoms: payment.fee!.atoms },
    txHash: TX, ledger: 1000, confirmedAt: new Date().toISOString(), requestId: null, intentId: payment.id, ...over,
  };
}

describe("confirmed by the server, but not proven by a receipt", () => {
  const confirmedWith = (receipts: (p: PaymentDto) => object[], signed = false) => {
    const made = world();
    const payment: PaymentDto = { ...made.payment, state: "CONFIRMED", closed: true, next: [], txHash: TX };
    // What this tab asked for and signed outlives what the server says about the payment afterwards.
    if (signed) remember(payment.id, { ...made.asked, signed: { to: payment.payee.address, feeAtoms: payment.fee!.atoms } });
    server({
      "GET /v1/payment-intents/[0-9a-f]+": () => json(payment),
      "GET /v1/payment-intents": () => json({ payments: [payment] }),
      "GET /v1/receipts": () => json({ receipts: receipts(payment) }),
      "GET /v1/me/balances": () => json(balances),
    });
    return payment;
  };
  const notPaid = () => {
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Payment");
    expect(screen.queryByText("Confirmed", { exact: true })).toBeNull();
    expect(text()).not.toContain("Read back from the ledger.");
    expect(screen.queryByRole("button", { name: /pay|approve/i })).toBeNull();
  };

  it("is still checking while there is no receipt", async () => {
    const payment = confirmedWith(() => []);
    render(<PaymentView id={payment.id} />);
    await screen.findByText("Still checking");
    notPaid();
  });

  it.each([
    ["another payee", { toAddress: WALLET }],
    ["another asset", { assetId: ASSET_IDS.XLM }],
    ["another amount", { amountAtoms: "5" }],
    ["another fee", { fee: { assetId: ASSET_IDS.USDC, atoms: "1" } }],
    ["a fee in another asset", { fee: { assetId: ASSET_IDS.XLM, atoms: "25000" } }],
    ["no fee", { fee: null }],
    ["another payer address", { ownAddress: WALLET }],
    ["another transaction", { txHash: "0".repeat(64) }],
  ])("is not shown as paid with a receipt for %s", async (_name, over) => {
    const payment = confirmedWith((p) => [receiptOf(p, over)], true);
    render(<PaymentView id={payment.id} />);
    await screen.findByText("Receipt does not match");
    notPaid();
  });

  it.each([["another reference", { intentId: "0".repeat(64) }], ["money received, not sent", { direction: "RECEIVED" }]])(
    "does not take a receipt of %s for this payment", async (_name, over) => {
      const payment = confirmedWith((p) => [receiptOf(p, over)]);
      render(<PaymentView id={payment.id} />);
      await screen.findByText("Still checking");
      notPaid();
    });

  it("holds the receipt to what was signed, not to what the server says later", async () => {
    const made = world();
    remember(made.payment.id, { ...made.asked, signed: { to: FRIEND, feeAtoms: made.payment.fee!.atoms } });
    // The server now tells the same different story in the payment and in the receipt.
    const told: PaymentDto = { ...made.payment, state: "CONFIRMED", closed: true, next: [], txHash: TX, amountAtoms: "900000000" };
    server({ "GET /v1/payment-intents/[0-9a-f]+": () => json(told), "GET /v1/receipts": () => json({ receipts: [receiptOf(told)] }) });
    render(<PaymentView id={told.id} />);
    await screen.findByText("Receipt does not match");
    notPaid();
  });

  it("is not listed as paid on the wallet page", async () => {
    confirmedWith(() => []);
    render(<Wallet />);
    await screen.findByText("Still checking");
    expect(screen.getByText("Waiting for you")).toBeTruthy();
    expect(screen.queryByText("Paid. Receipt matches.")).toBeNull();
    expect(screen.queryByText("Confirmed", { exact: true })).toBeNull();
  });
});

describe("a fee that rose", () => {
  const NEXT = "c".repeat(64);
  const rose = (field = "FEE_ROSE") => json({ error: { code: "PAYMENT_CHANGED", field, requestId: "r1" } }, 409);
  function world2(extra: Record<string, Answer>, closed: boolean) {
    const made = world();
    const body = { kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: PERSON }, asset: "USDC", amountAtoms: "50000000", feeMode: "USDC", maxFeeAtoms: "10000000" } as const;
    let old = started(made, {});
    remember(old.id, { ...made.asked, again: { body } });
    const over = () => { old = { ...old, state: "CANCELLED", closed, reason: "FEE_ROSE:900000", next: [] }; return old; };
    const fresh = () => ({ ...old, id: NEXT, state: "QUOTED", closed: false, reason: null, next: ["SIGN", "CANCEL"], fee: { asset: "USDC" as const, atoms: "90000" } });
    const calls = server({
      [`GET /v1/payment-intents/${NEXT}`]: () => json(fresh()),
      "GET /v1/payment-intents/[0-9a-f]+": () => json(old),
      "GET /v1/payment-intents": () => json({ payments: [old] }),
      "GET /v1/me/balances": () => json(balances),
      "POST /v1/payment-intents": () => json({ ...fresh(), state: "DRAFT", next: ["QUOTE"] }),
      "POST /v1/payment-intents/.*/quote": () => json(fresh()),
      ...extra,
    });
    const close = () => { old = { ...old, closed: true }; };
    return { made, body, calls, over, close, payload: () => ({ ...made.payload, expiresAt: old.expiresAt!, signers: made.payload.signers.map((s) => ({ ...s, expiresAt: old.expiresAt! })) }) };
  }
  const renew = async (flow: ReturnType<typeof world2>) => {
    await screen.findByText("The network fee rose.");
    expect(text()).not.toContain("FEE_ROSE");
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    // Nothing new is made until it is asked for.
    expect(flow.calls.filter((c) => c.method === "POST" && c.url === "/v1/payment-intents")).toHaveLength(0);
    await click("Get the new price");
    await waitFor(() => expect(location.hash).toBe(`#/wallet/payments/${NEXT}`));
    const made = flow.calls.filter((c) => c.method === "POST" && c.url === "/v1/payment-intents");
    expect(made.map((c) => c.body)).toEqual([flow.body]);
    expect(made[0]!.key).toBeTruthy();
    expect(JSON.parse(sessionStorage.getItem("sync.asked")!)[NEXT]).toMatchObject({ atoms: "50000000", before: { asset: "USDC", atoms: flow.made.payment.fee!.atoms } });
  };

  it("before signing: offers the new price, and no prompt is ever shown", async () => {
    const get = passkey();
    const flow: ReturnType<typeof world2> = world2({ "POST /v1/payment-intents/.*/signing-payload": () => { flow.over(); return rose(); } }, true);
    render(<PaymentView id={flow.made.payment.id} />);
    await renew(flow);
    expect(get).not.toHaveBeenCalled();
  });

  it("after signing: sends nothing, never signs again by itself, and offers the new price", async () => {
    const get = passkey();
    const flow: ReturnType<typeof world2> = world2({
      "POST /v1/payment-intents/.*/signing-payload": () => json(flow.payload()),
      "POST /v1/payment-intents/.*/authorizations": () => { flow.over(); return json({ error: { code: "PAYMENT_PENDING", field: "FEE_ROSE", requestId: "r1" } }, 409); },
    }, false);
    render(<PaymentView id={flow.made.payment.id} />);
    const button = await screen.findByRole("button", { name: "Approve with passkey" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(button);
    // While the old approval could still be carried out, there is nothing to press.
    await screen.findByText(/once this one is over/);
    expect(screen.queryByRole("button", { name: /Get the new price|Approve|pay/i })).toBeNull();
    flow.close();
    await screen.findByRole("button", { name: "Get the new price" }, { timeout: 5000 });
    await renew(flow);
    expect(get).toHaveBeenCalledTimes(1);
    expect(flow.calls.some((c) => c.url.endsWith("/submit"))).toBe(false);
  });

  it("shows the old and the new price on the new one, which still needs approval", async () => {
    const made = world();
    const payment = started(made, { fee: { asset: "USDC", atoms: "90000" } });
    remember(payment.id, { ...made.asked, before: { asset: "USDC", atoms: "25000" } });
    server({ "GET /v1/payment-intents/[0-9a-f]+": () => json(payment), "GET /v1/me/balances": () => json(balances) });
    render(<PaymentView id={payment.id} />);
    await screen.findByText(/The network fee rose. Before:/);
    expect(text()).toContain("Before: 0.0025 USDC. Now: 0.009 USDC");
  });
});

describe("a payment's state", () => {
  const cases: [string, Partial<PaymentDto>, string, boolean][] = [
    ["waiting in the network", { state: "SUBMITTED" }, "Pending", false],
    ["unknown", { state: "UNKNOWN" }, "May still go through", false],
    ["failed but not closed", { state: "FAILED" }, "May still go through", false],
    ["cancelled but not closed", { state: "CANCELLED" }, "May still go through", false],
    ["failed for good", { state: "FAILED", closed: true }, "Failed", false],
    ["expired for good", { state: "EXPIRED", closed: true }, "Expired", false],
    ["confirmed", { state: "CONFIRMED", closed: true, txHash: TX }, "Confirmed", true],
  ];
  it.each(cases)("%s", async (_name, over, label, receipt) => {
    const made = world();
    const payment: PaymentDto = { ...made.payment, next: [], ...over };
    server({ "GET /v1/payment-intents/[0-9a-f]+": () => json(payment), "GET /v1/receipts": () => json({ receipts: [receiptOf(payment)] }) });
    render(<PaymentView id={made.payment.id} />);
    await screen.findByText(label);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(receipt ? "Receipt" : "Payment");
    expect(screen.queryByRole("button", { name: /pay|approve/i })).toBeNull();
  });
});

describe("another wallet (simulated)", () => {
  const linked = { id: "77777777-1111-4111-8111-777777777777", address: WALLET, status: "VERIFIED", method: "SEP53_MESSAGE", capabilities: ["FUNDING_SOURCE"], verifiedAt: new Date().toISOString() };
  const fake = (over: Partial<WalletAdapter> = {}): WalletAdapter => ({
    name: "Simulated wallet", connect: async () => ({ address: WALLET, networkPassphrase: "Test SDF Network ; September 2015" }),
    signMessage: async () => "c2ln", signTransaction: async () => "", signAuthEntry: async () => "", ...over,
  });
  const routes: Record<string, Answer> = {
    "GET /v1/me/wallets": () => json({ networkId: "ab".repeat(32), account: null, linked: [] }),
    "POST /v1/wallets/connect/challenge": () => json({ challengeId: "88888888-1111-4111-8111-888888888888", method: "SEP53_MESSAGE", payload: "Prove you hold this key", networkPassphrase: "Test SDF Network ; September 2015", expiresAt: new Date(Date.now() + 3e5).toISOString() }),
    "POST /v1/wallets/connect/verify": () => json(linked),
    "DELETE /v1/me/wallets/.*": () => json({ ok: true }),
  };

  it("links with one press, which signs the server's message, and says no money moved", async () => {
    const calls = server(routes);
    setWalletLoader(async () => fake());
    render(<Wallets people={people} />);
    await screen.findByRole("button", { name: "Connect Freighter" });
    expect(text()).toContain("You sign one message. No money moves.");
    expect(text()).toContain("It can't open or recover anything in Sync.");
    await click("Connect Freighter");
    await screen.findByText(/No money moved/);
    expect(calls.find((c) => c.url.endsWith("/verify"))!.body!.signature).toBe("c2ln");
  });

  it.each([
    ["no extension", { connect: async () => { throw new WalletError("UNAVAILABLE"); } }, /No wallet could be reached/],
    ["another network", { connect: async () => ({ address: WALLET, networkPassphrase: "Public Global Stellar Network ; September 2015" }) }, /on another network/],
    ["refused to connect", { connect: async () => { throw new WalletError("REFUSED"); } }, /did not sign/],
  ] as [string, Partial<WalletAdapter>, RegExp][])("stops at %s", async (_name, over, said) => {
    const calls = server(routes);
    setWalletLoader(async () => fake(over));
    render(<Wallets people={people} />);
    await screen.findByRole("button", { name: "Connect Freighter" });
    await click("Connect Freighter");
    await screen.findByText(said);
    expect(calls.some((c) => c.url.includes("/connect/"))).toBe(false);
  });

  it("stops when the account was changed in the wallet before signing", async () => {
    const calls = server(routes);
    setWalletLoader(async () => fake({ signMessage: async () => { throw new WalletError("ACCOUNT"); } }));
    render(<Wallets people={people} />);
    await screen.findByRole("button", { name: "Connect Freighter" });
    await click("Connect Freighter");
    await screen.findByText(/on another account than the one chosen/);
    expect(calls.some((c) => c.url.endsWith("/verify"))).toBe(false);
  });

  it("removes a link only after asking", async () => {
    const calls = server({ ...routes, "GET /v1/me/wallets": () => json({ networkId: "ab".repeat(32), account: null, linked: [linked] }) });
    render(<Wallets people={people} />);
    await userEvent.click(await screen.findByRole("button", { name: /^Remove wallet/ }));
    expect(text()).toContain("It moves no money");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await click("Remove");
    await screen.findByText(/^Removed/);
  });

  it("says that paying is unavailable, and warns that a payment becomes theirs", async () => {
    server({ ...routes, "GET /v1/me/wallets": () => json({ networkId: "ab".repeat(32), account: null, linked: [linked] }) });
    render(<Wallets people={people} />);
    await userEvent.click(await screen.findByRole("button", { name: "Pay from it" }));
    await screen.findByText(/Paying is unavailable/);
    cleanup();
    server({ ...routes, "GET /v1/me/wallets": () => json({ networkId: "ab".repeat(32), account: null, linked: [linked] }), "GET /v1/me/balances": () => json(balances) });
    render(<Wallets people={people} />);
    await userEvent.click(await screen.findByRole("button", { name: "Pay from it" }));
    await userEvent.selectOptions(await screen.findByLabelText("Pay into"), "contact");
    expect(text()).toContain("What you pay becomes theirs. You cannot take it back");
  });
});

it("reaches the wallet page from the app's navigation", async () => {
  server({
    "GET /v1/auth/session": () => json({ user: { id: PERSON, displayName: "Ada Example" }, expiresAt: new Date(Date.now() + 3.6e6).toISOString() }),
    "GET /v1/groups": () => json({ groups: [] }),
  });
  location.hash = "#/wallet";
  await act(async () => { render(<App />); });
  await screen.findByRole("heading", { level: 1, name: "Wallet" });
  expect(within(document.querySelector("header.sidebar") as HTMLElement).getAllByRole("link", { name: "Wallet" }).length).toBeGreaterThan(0);
});

describe("when the node gives no answer", () => {
  it("refuses to sign, shows a plain message with Try again, and recovers when the node answers", async () => {
    const made = world("pay");
    const payment = started(made);
    const get = passkey();
    nodeSilent();
    server({
      "GET /v1/me/balances": () => json(balances),
      "GET /v1/payments": () => json({ payments: [payment] }),
      "GET /v1/payment-intents": () => json({ payments: [payment] }),
      [`GET /v1/payment-intents/${payment.id}`]: () => json(payment),
      [`POST /v1/payment-intents/${payment.id}/signing-payload`]: () => json({ ...made.payload, expiresAt: payment.expiresAt, signers: made.payload.signers.map((s) => ("expiresAt" in s ? { ...s, expiresAt: payment.expiresAt } : s)) }),
    });
    render(<PaymentView id={payment.id} />);
    await screen.findByText(/network could not be asked directly/);
    expect((screen.getByRole("button", { name: "Approve with passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect(get).not.toHaveBeenCalled();
    nodeAt();
    await click("Try again");
    await waitFor(() => expect((screen.getByRole("button", { name: "Approve with passkey" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("blocks signing if the node goes silent at the moment Approve is pressed", async () => {
    const made = world("pay");
    const payment = started(made);
    const get = passkey();
    server({
      "GET /v1/me/balances": () => json(balances),
      "GET /v1/payments": () => json({ payments: [payment] }),
      "GET /v1/payment-intents": () => json({ payments: [payment] }),
      [`GET /v1/payment-intents/${payment.id}`]: () => json(payment),
      [`POST /v1/payment-intents/${payment.id}/signing-payload`]: () => json({ ...made.payload, expiresAt: payment.expiresAt, signers: made.payload.signers.map((s) => ("expiresAt" in s ? { ...s, expiresAt: payment.expiresAt } : s)) }),
    });
    render(<PaymentView id={payment.id} />);
    const button = await screen.findByRole("button", { name: "Approve with passkey" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    nodeSilent();
    await userEvent.click(button);
    await screen.findByText(/network could not be asked directly/);
    expect((screen.getByRole("button", { name: "Approve with passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });
});
