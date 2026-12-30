// @vitest-environment jsdom
/**
 * LOCAL_UNIT. The wallet page's "From another chain" against a SIMULATED server and a wallet test double. No chain,
 * wallet or relayer takes part, so nothing here is evidence that money moves.
 */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MyArrivals } from "@sync-stellar/schemas";
import { Wallet } from "../src/views/Wallet.tsx";
import { forgetWalletRequests } from "../src/lib/fromChain.ts";
import { json, refusal } from "./helpers.ts";
import { CHAIN_ID, installLocks, OTHER_ADDRESS, someContract, SOURCES, statusOf, transferOf, walletDouble } from "./chain-double.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

const ACCOUNT = someContract(7);
const NETWORK = "0".repeat(64);
/** One deadline for the quote and its calls, as a server keeps one: built a second apart they would differ. */
const EXPIRES = Math.floor(Date.now() / 1000) + 23 * 3600;
const made = () => transferOf(ACCOUNT, { expiresAt: EXPIRES });
let listed: MyArrivals;
let replies: Record<string, () => Response | Promise<Response>>;
let asked: string[];
let remove: (() => void) | null = null;

beforeEach(() => {
  installLocks();
  forgetWalletRequests();
  localStorage.clear();
  asked = [];
  listed = { sources: SOURCES, arrivals: [] };
  replies = {
    "GET /v1/me/balances": () => json({ networkId: NETWORK, account: { address: ACCOUNT, deployed: true, balances: [] }, wallets: [] }),
    "GET /v1/me/receive": () => json({ status: "READY", address: ACCOUNT, reason: null, networkId: NETWORK, assets: ["XLM", "USDC"] }),
    "GET /v1/bridge-arrivals": () => json(listed),
    "POST /v1/bridge-arrivals/quote": () => json(made().quote),
    [`POST /v1/bridge-arrivals/${CHAIN_ID}/burn`]: () => json(made().burn),
    [`POST /v1/bridge-arrivals/${CHAIN_ID}/source`]: () => json({ ok: true }),
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call = `${init.method ?? "GET"} ${url.split("?")[0]}`;
    asked.push(call);
    return replies[call]?.() ?? refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
});
afterEach(() => { cleanup(); remove?.(); remove = null; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const user = () => userEvent.setup();
const click = async (name: string | RegExp) => user().click(await screen.findByRole("button", { name }));
const dialog = () => screen.getByRole("dialog");
const sees = (text: string | RegExp) => waitFor(() => expect(dialog().textContent).toMatch(text), { timeout: 4000 });
/** The line on the wallet page, which the activity list may name too. */
const openWaiting = async () => user().click(await waitFor(() => document.querySelector<HTMLElement>(".chain-waiting") ?? Promise.reject(new Error("no line"))));
const sent = (path: string) => asked.filter((a) => a === path).length;
const BURN = `POST /v1/bridge-arrivals/${CHAIN_ID}/burn`;
const SOURCE = `POST /v1/bridge-arrivals/${CHAIN_ID}/source`;

function wallet(state: Parameters<typeof walletDouble>[0] = {}) {
  const double = walletDouble(state);
  remove = double.install();
  return double;
}
async function open() {
  render(<Wallet />);
  await click("Add money");
  await click("From another chain");
}
/** Opens again from the wallet page, as after a reload or in a second tab. */
async function reopen() {
  cleanup();
  forgetWalletRequests();
  render(<Wallet />);
  await openWaiting();
}
async function howMuch(text = "25") {
  await open();
  await user().type(await screen.findByLabelText("USDC"), text);
  await click("Continue");
}
async function toSend(double = wallet()) {
  await howMuch();
  await click(/Connect Test double wallet/);
  await click("Approve 25 USDC");
  await screen.findByRole("button", { name: "Send 25 USDC" });
  return double;
}

describe("how much, connect, approve, send, on its way, arrived", () => {
  it("goes one step at a time, burns once, reports the hash, and says arrived only on the ledger's word", async () => {
    const double = await toSend();
    expect(sent(BURN)).toBe(1);
    await click("Send 25 USDC");
    await sees(/on its way/i);
    expect(double.burns()).toHaveLength(1);
    await waitFor(() => expect(sent(SOURCE)).toBeGreaterThanOrEqual(1));
    expect(dialog().textContent).not.toMatch(/arrived/i);
    listed = { sources: SOURCES, arrivals: [statusOf(ACCOUNT, "CREDITED", { creditedAtoms: "250000000", creditTxHash: "9".repeat(64), sources: [{ txHash: double.burns()[0]!.hash, state: "MINTED", reason: null, destinationTxHash: null }] })] };
    await reopen();
    await sees(/arrived/i);
    expect(within(dialog()).getByRole("link", { name: /Receipt on the ledger/ })).toBeTruthy();
    await click("Done");
    await sees("How much?");
    expect(document.body.textContent).toMatch("+25 USDC");
  });

  it("shows nothing where the server offers nothing, or has no such route", async () => {
    listed = { sources: [], arrivals: [] };
    render(<Wallet />);
    await click("Add money");
    await screen.findByRole("button", { name: "Copy address" });
    expect(screen.queryByRole("button", { name: "From another chain" })).toBeNull();
    cleanup();
    delete replies["GET /v1/bridge-arrivals"];
    render(<Wallet />);
    await click("Add money");
    await screen.findByRole("button", { name: "Copy address" });
    expect(screen.queryByRole("button", { name: "From another chain" })).toBeNull();
  });

  it("turns away a chain it cannot check before asking anything", async () => {
    listed = { sources: [{ ...SOURCES[0]!, chainId: 8453, sourceDomain: 6 }], arrivals: [] };
    await open();
    await sees("Do not send anything");
    expect(sent("POST /v1/bridge-arrivals/quote")).toBe(0);
  });

  it("says do not send, with no wallet button, when what was prepared differs", async () => {
    replies["POST /v1/bridge-arrivals/quote"] = () => { const q = made().quote; return json({ ...q, summary: { ...q.summary!, payee: someContract(9) } }); };
    wallet();
    await howMuch();
    await sees("Do not send anything");
    expect(screen.queryByRole("button", { name: /Connect|Approve|Send/ })).toBeNull();
  });

  it("refuses an amount it cannot say exactly, and asks nothing", async () => {
    await open();
    await user().type(await screen.findByLabelText("USDC"), "0.0000001");
    await sees("at most 6 decimals");
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    ["CCTP_ROUTE_DISABLED", "switched off"], ["ACCOUNT_NOT_VERIFIED", "could not be confirmed"],
  ])("says why the server will not: %s", async (reason, words) => {
    replies["POST /v1/bridge-arrivals/quote"] = () => json({ id: null, canBurn: false, reason, pair: null, claimId: null, expiresAt: null, summary: null });
    await howMuch();
    await sees(words);
  });

  it("switches the wallet to Arc, says too little, and says no gas, with no approve button", async () => {
    const double = wallet({ chainId: 1, units: 1n });
    await howMuch();
    await click(/Connect/);
    await sees("on another chain");
    await click("Switch to Arc testnet");
    await sees("Not enough USDC");
    double.state.units = 100_000_000n;
    double.state.native = 25_000_000n * 10n ** 12n;
    await click("Check again");
    await sees("for the fee");
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
    double.state.readable = false;
    await click("Check again");
    await sees("Not known");
    expect(sent(BURN)).toBe(0);
  });

  it("says when the wallet refuses to connect or to approve, and keeps the way on", async () => {
    const double = wallet({ connect: "refuses", approve: "refuses" });
    await howMuch();
    await click(/Connect/);
    await sees("You declined in your wallet");
    double.state.connect = "ok";
    await click(/Connect/);
    await click("Approve 25 USDC");
    await sees("Nothing was sent");
    expect(double.burns()).toHaveLength(0);
    await click("Cancel, nothing was sent");
    await sees("How much?");
  });

  it("says a refused burn was not sent, and lets it be sent", async () => {
    const double = await toSend();
    double.state.burn = "refuses";
    await click("Send 25 USDC");
    await sees("Nothing was sent");
    double.state.burn = "ok";
    await click("Send 25 USDC");
    await sees(/on its way/i);
    expect(double.burns()).toHaveLength(1);
  });

  it("sends nothing when the chain was switched between approval and burn, or the account changed", async () => {
    const double = await toSend();
    double.state.chainId = 8453;
    await click("Send 25 USDC");
    await sees("another chain");
    double.state.chainId = 5042002;
    double.state.account = OTHER_ADDRESS;
    double.emit("accountsChanged", [OTHER_ADDRESS]);
    await sees("Switch back to 0x1111");
    expect(screen.queryByRole("button", { name: "Send 25 USDC" })).toBeNull();
    expect(double.burns()).toHaveLength(0);
  });
});

describe("after a reload, and in a second tab", () => {
  it("carries on from the approval without asking for the calls again", async () => {
    const double = await toSend();
    await reopen();
    await click(/Connect/);
    await click("Send 25 USDC");
    await sees(/on its way/i);
    expect([sent(BURN), double.burns().length]).toEqual([1, 1]);
  });

  it.each([["throws"], ["silent"]] as const)("offers no second burn after a wallet that %s, and takes the hash found again", async (how) => {
    const double = await toSend();
    double.state.burn = how;
    await click("Send 25 USDC");
    await waitFor(() => expect(double.burns()).toHaveLength(1));
    await reopen();
    await sees("We don't know if it was sent");
    expect(dialog().textContent).not.toMatch(/fail/i);
    expect(screen.queryByRole("button", { name: /^(Send|Approve|Continue|Start a new one)/ })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    // A hash the wallet does not have, and the approval's: neither is passed on.
    await click(/Connect/);
    const box = screen.getByLabelText("Burn transaction hash");
    await user().type(box, `0x${"f".repeat(64)}`);
    await click("Follow it");
    await sees("does not know that hash");
    await user().clear(box);
    await user().type(box, double.sent[0]!.hash);
    await click("Follow it");
    await sees("another transaction");
    expect(sent(SOURCE)).toBe(0);
    await user().clear(box);
    await user().type(box, double.burns()[0]!.hash);
    await click("Follow it");
    await sees(/on its way/i);
    expect([sent(SOURCE) >= 1, double.burns().length]).toEqual([true, 1]);
  });

  it("tells a kept hash to the server again when the answer was lost", async () => {
    replies[SOURCE] = () => Promise.reject(new TypeError("Failed to fetch"));
    const double = await toSend();
    await click("Send 25 USDC");
    await sees(/on its way/i);
    const before = sent(SOURCE);
    replies[SOURCE] = () => json({ ok: true });
    await reopen();
    await sees(/on its way/i);
    await waitFor(() => expect(sent(SOURCE)).toBeGreaterThan(before));
    expect(double.burns()).toHaveLength(1);
  });

  it("shows the second tab only what exists", async () => {
    const double = await toSend();
    const second = render(<Wallet />);
    await click("Send 25 USDC");
    await sees(/on its way/i);
    await waitFor(() => expect(second.container.textContent).toMatch(/on its way/i));
    expect(double.burns()).toHaveLength(1);
  });

  it("follows one started on another device, without a way to send it again", async () => {
    listed = { sources: SOURCES, arrivals: [statusOf(ACCOUNT, "AWAITING_SOURCE")] };
    render(<Wallet />);
    await openWaiting();
    await sees("another device");
    expect(screen.queryByRole("button", { name: /^(Continue|Send|Approve|Start a new one)/ })).toBeNull();
  });

  it("lets an unknown one go only after its time, and only on the member's word", async () => {
    listed = { sources: SOURCES, arrivals: [statusOf(ACCOUNT, "AWAITING_SOURCE", { expiresAt: Math.floor(Date.now() / 1000) - 10 })] };
    render(<Wallet />);
    await openWaiting();
    const start = await screen.findByRole("button", { name: "Start a new one" });
    expect((start as HTMLButtonElement).disabled).toBe(true);
    await user().click(screen.getByRole("checkbox"));
    await user().click(start);
    await sees("How much?");
  });

  it("offers nothing when the list cannot be read at all, and still shows what is kept here", async () => {
    replies["GET /v1/bridge-arrivals"] = () => refusal("INTERNAL", 500);
    render(<Wallet />);
    await click("Add money");
    await screen.findByRole("button", { name: "Copy address" });
    expect(screen.queryByRole("button", { name: "From another chain" })).toBeNull();
    cleanup();
    replies["GET /v1/bridge-arrivals"] = () => json(listed);
    const double = await toSend();
    double.state.burn = "throws";
    await click("Send 25 USDC");
    replies["GET /v1/bridge-arrivals"] = () => refusal("INTERNAL", 500);
    await reopen();
    await sees("We don't know if it was sent");
  });

  it("does not say on its way for a typed hash the server would not take", async () => {
    const double = await toSend();
    double.state.burn = "throws";
    await click("Send 25 USDC");
    await reopen();
    await sees("We don't know if it was sent");
    replies[SOURCE] = () => refusal("REQUEST_INVALID", 400);
    await user().type(screen.getByLabelText("Burn transaction hash"), `0x${"a".repeat(64)}`);
    await click("Follow it");
    await sees("That hash was not taken");
    expect(dialog().textContent).toMatch("We don't know if it was sent");
    expect(dialog().textContent).not.toMatch(/on its way/i);
  });

  it("starts nothing new while the receiving address is not the same account", async () => {
    replies["GET /v1/me/receive"] = () => json({ status: "UNAVAILABLE", address: null, reason: "x", networkId: NETWORK, assets: ["USDC"] });
    await open();
    await sees("not confirmed just now");
    expect(screen.queryByLabelText("USDC")).toBeNull();
  });
});

describe("while the wallet is asking", () => {
  it("says confirm in your wallet, with no hash box, until a reload or two minutes without an answer", async () => {
    const double = await toSend();
    double.state.burn = "silent";
    await click("Send 25 USDC");
    await sees("Confirm in your wallet");
    expect(screen.queryByLabelText("Burn transaction hash")).toBeNull();
    expect(dialog().textContent).not.toMatch("We don't know");
    // The panel closed and opened again is the same page: still asking.
    await click("Close");
    await openWaiting();
    await sees("Confirm in your wallet");
    const later = Date.now() + 2 * 60_000 + 1000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await sees("We don't know if it was sent");
    expect(screen.getByLabelText("Burn transaction hash")).toBeTruthy();
    expect(double.burns()).toHaveLength(1);
  });

  it("says not known at once after an error that is not a refusal", async () => {
    const double = await toSend();
    double.state.burn = "throws";
    await click("Send 25 USDC");
    await sees("We don't know if it was sent");
  });

  it("takes the hash of a transaction that was sped up while the first is still on its way", async () => {
    const double = await toSend();
    double.state.mined.burn = null;
    await click("Send 25 USDC");
    await sees(/on its way/i);
    const speeded = `0x${"e".repeat(64)}`;
    double.sent.push({ ...double.burns()[0]!, hash: speeded });
    await user().click(screen.getByText("Sped up or replaced it?"));
    await user().type(screen.getByLabelText("Burn transaction hash"), speeded);
    const before = sent(SOURCE);
    await click("Follow it");
    await waitFor(() => expect(sent(SOURCE)).toBeGreaterThan(before));
    expect(localStorage.getItem(`sync.from-chain.${ACCOUNT}`)).toContain(speeded);
  });
});

describe("late, coming back and came back", () => {
  const source = [{ txHash: `0x${"3".repeat(64)}`, state: "SENT" as const, reason: null, destinationTxHash: null }];
  it.each([
    ["late", statusOf(ACCOUNT, "AWAITING_ATTESTATION", { sources: source, createdAt: new Date(Date.now() - 3600_000).toISOString() }), "Taking longer than usual"],
    ["coming back", statusOf(ACCOUNT, "RECOVERY_NEEDED", { sources: source, outlook: "This cannot pay. The money goes back to your account." }), "Coming back"],
    ["rejected", statusOf(ACCOUNT, "SOURCE_REJECTED", { sources: [{ ...source[0]!, state: "REJECTED" }] }), "not accepted"],
  ])("says it is %s", async (_name, arrival, words) => {
    listed = { sources: SOURCES, arrivals: [arrival] };
    render(<Wallet />);
    await openWaiting();
    await sees(words);
  });

  it("shows money that came back in the activity, not as money added twice", async () => {
    listed = { sources: SOURCES, arrivals: [statusOf(ACCOUNT, "RECOVERED", { sources: source, recoveries: [{ txHash: "4".repeat(64), atoms: "250000000" }] })] };
    render(<Wallet />);
    await screen.findByText(/Came back/);
  });

  it("disables what would reach the server or the wallet while offline", async () => {
    wallet();
    await open();
    await user().type(await screen.findByLabelText("USDC"), "25");
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    await sees("You are offline");
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("calls that differ", () => {
  it("says do not send, asks no wallet to sign, and keeps nothing", async () => {
    replies[BURN] = () => { const calls = made().burn; return json({ ...calls, approve: { ...calls.approve, data: `${calls.approve.data.slice(0, -64)}${"f".repeat(64)}` } }); };
    const double = wallet();
    await howMuch();
    await click(/Connect/);
    await click("Approve 25 USDC");
    await sees("Do not send anything");
    expect(double.sent).toHaveLength(0);
    expect(localStorage.getItem(`sync.from-chain.${ACCOUNT}`)).toBeNull();
  });
});

describe("another wallet", () => {
  it("shows the two calls once, and then only takes the hash", async () => {
    await howMuch();
    await user().click(await screen.findByText("Use another wallet"));
    await click("Show the two calls");
    await sees("Send each once");
    expect((screen.getByLabelText("2. Burn, data") as HTMLTextAreaElement).value).toBe(made().burn.burn.data);
    expect(screen.queryByRole("button", { name: /^(Send|Approve|Continue|Cancel)/ })).toBeNull();
    expect(sent(BURN)).toBe(1);
    expect(localStorage.getItem(`sync.from-chain.${ACCOUNT}`)).toContain('"phase":"manual"');
  });
});
