// @vitest-environment jsdom
/** LOCAL_UNIT. Making a wallet: one press, what is said before it, and every way it can stop and pick up again. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SetUpPayments } from "../src/views/SetUpPayments.tsx";
import * as passkeys from "../src/lib/passkeys.ts";
import * as signing from "../src/lib/signing.ts";
import { contract, json, refusal } from "./helpers.ts";

const UUID = (n: number): string => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const LATER = new Date(Date.now() + 300_000).toISOString();
const ME = UUID(1);
const FLAG = `sync.wallet-creating.${ME}`;
const transaction = (finality: "PENDING" | "UNKNOWN" | "FAILED") => ({
  state: finality === "PENDING" ? "SUBMITTED" : finality, finality, txHash: "cd".repeat(32), ledger: null, updatedAt: LATER,
});

interface World {
  passkeys: number; account: string | null; ready: boolean; activation: string; canFirst: boolean;
  deployment: null | { executionId: string; transaction: ReturnType<typeof transaction>; smartAccount: null };
  activate: () => Response; deploy: () => Response; verify: () => Response; email: string | null;
}

function world(over: Partial<World> = {}) {
  const w: World = {
    passkeys: 0, account: null, ready: true, activation: "GRANTED", canFirst: true, deployment: null, email: "a…@example.com",
    activate: () => { w.account = contract("A"); return json({ status: "ACTIVE", address: contract("A"), txHash: null }); },
    deploy: () => { w.account = contract("A"); return json({ executionId: UUID(3), transaction: { ...transaction("PENDING"), state: "CONFIRMED", finality: "CONFIRMED" }, smartAccount: contract("A") }); },
    verify: () => { w.passkeys = 1; return json({ credentialId: "a", role: "OWNER", kind: "PLATFORM", active: true }); },
    ...over,
  };
  const calls: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/v1/me/login-methods") return json({ email: w.email ? { id: UUID(2), masked: w.email, verifiedAt: LATER } : null, wallets: [], passkeys: w.passkeys, confirmWith: w.passkeys ? ["PASSKEY"] : ["EMAIL"], firstPasskeyReady: w.ready && !w.passkeys });
    if (url === "/v1/account") return json({ smartAccount: w.account, passkeys: w.passkeys ? [{ credentialId: "a", role: "OWNER", kind: "PLATFORM", active: true }] : [], deployment: w.deployment });
    if (url === "/v1/me/activation" && method === "GET") return json(w.account ? { status: "ACTIVE", grant: null, payWithFirstPayment: false }
      : { status: w.activation, grant: w.activation === "GRANTED" ? { source: "TESTNET_BUDGET", maxFeeStroops: "2500000", expiresAt: LATER } : null, payWithFirstPayment: w.canFirst });
    if (url === "/v1/me/activation") return w.activate();
    if (url === "/v1/account/deployment") return w.deploy();
    if (url === "/v1/account/passkeys/challenge") return json({ challengeId: UUID(7), expiresAt: LATER, publicKey: {} });
    if (url === "/v1/account/passkeys") return w.verify();
    if (url === "/v1/auth/email/start") return json({ challengeId: UUID(5), expiresInSeconds: 300, resendAfterSeconds: 60 });
    if (url === "/v1/auth/email/verify") { w.ready = true; return json({ result: "CONFIRMED" }); }
    throw new Error(`unexpected ${method} ${url}`);
  }));
  const posts = () => calls.filter((c) => c.method === "POST").map((c) => c.url);
  return { w, calls, posts };
}

const made = () => vi.spyOn(signing, "register").mockResolvedValue({ challengeId: UUID(7), credential: { type: "REGISTRATION", credentialId: "a", clientDataJSON: "b", attestationObject: "c" } });
const press = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));
const heading = (name: string) => screen.findByRole("heading", { level: 1, name });
const view = () => render(<SetUpPayments userId={ME} name="Ada" />);
const text = () => document.body.textContent ?? "";

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); location.hash = ""; });

describe("making a wallet", () => {
  it("says what opens it and what email cannot do, shows the quote, and sends nothing before the press", async () => {
    const { posts } = world();
    view();
    await heading("Create your wallet");
    expect(text()).toContain("Only your passkey opens it. Email can't restore it.");
    await press("How it works");
    await screen.findByText("The test budget");
    expect(screen.getByText("0.25 XLM")).toBeTruthy();
    expect(screen.getByText("Stellar testnet")).toBeTruthy();
    expect(posts()).toEqual([]);
  });

  it("makes the passkey and then the account with one press, under the grant", async () => {
    made();
    const { posts } = world();
    view();
    await press("Create wallet");
    await heading("Your wallet is ready");
    expect(posts()).toEqual(["/v1/account/passkeys/challenge", "/v1/account/passkeys", "/v1/me/activation"]);
    expect(screen.getByRole("button", { name: "Add a backup passkey" })).toBeTruthy();
    expect(localStorage.getItem(FLAG)).toBeNull();
  });

  it("uses the sponsor's way when there is no grant", async () => {
    made();
    const { posts } = world({ activation: "NEEDS_PAYER" });
    view();
    await press("Create wallet");
    await heading("Your wallet is ready");
    expect(posts()).toContain("/v1/account/deployment");
    expect(posts()).not.toContain("/v1/me/activation");
  });

  it("asks for one code when the sign-in is too old, and carries on to the passkey by itself", async () => {
    made();
    const { calls, posts } = world({ ready: false });
    view();
    await press("Create wallet");
    expect(await screen.findByText("Confirm it's you. Code sent to a…@example.com")).toBeTruthy();
    expect(calls.find((c) => c.url === "/v1/auth/email/start")!.body).toEqual({ purpose: "STEP_UP", step: { action: "FIRST_PASSKEY", target: "" } });
    expect(posts()).not.toContain("/v1/account/passkeys/challenge");
    await userEvent.type(screen.getByLabelText(/Confirm it's you/), "123456");
    await heading("Your wallet is ready");
    expect(posts().filter((u) => u === "/v1/auth/email/start")).toHaveLength(1);
  });

  it("says no passkey was made when the device prompt is closed, and creates nothing", async () => {
    vi.spyOn(signing, "register").mockRejectedValue(Object.assign(new Error("closed"), { name: "NotAllowedError" }));
    const { posts } = world();
    view();
    await press("Create wallet");
    expect(await screen.findByText("No passkey made. Try again.")).toBeTruthy();
    expect(posts()).toEqual(["/v1/account/passkeys/challenge"]);
  });

  it("makes one passkey and one account however often the button is pressed", async () => {
    made();
    const { posts } = world();
    view();
    const button = await screen.findByRole("button", { name: "Create wallet" });
    fireEvent.click(button);
    fireEvent.click(button);
    await heading("Your wallet is ready");
    expect(posts().filter((u) => u === "/v1/account/passkeys")).toHaveLength(1);
    expect(posts().filter((u) => u === "/v1/me/activation")).toHaveLength(1);
  });

  it("says the first payment finishes it when nobody can pay now", async () => {
    made();
    world({ activation: "NEEDS_PAYER", deploy: () => refusal("SPONSOR_LOW", 409) });
    view();
    await press("Create wallet");
    await heading("Ready");
    expect(text()).toContain("Your first payment finishes the set-up.");
    expect(screen.queryByRole("button", { name: "Add a backup passkey" })).toBeNull();
    expect(localStorage.getItem(FLAG)).toBeNull();
  });

  it("does not promise that when a first payment cannot create it either", async () => {
    made();
    world({ activation: "NEEDS_PAYER", canFirst: false, deploy: () => refusal("SPONSOR_LOW", 409) });
    view();
    await press("Create wallet");
    expect(await screen.findByText("A wallet can't be created right now. Try later.")).toBeTruthy();
    expect(text()).not.toContain("Your first payment finishes the set-up.");
  });

  it("reads the reason beside the code: a test budget with nothing left is nobody to pay", async () => {
    made();
    world({ canFirst: false, activate: () => json({ error: { code: "FEE_UNAVAILABLE", field: "SPONSOR_BUDGET_EXHAUSTED", requestId: UUID(9) } }, 503) });
    view();
    await press("Create wallet");
    expect(await screen.findByText("A wallet can't be created right now. Try later.")).toBeTruthy();
    expect(localStorage.getItem(FLAG)).toBeNull();
  });

  it("adds a backup through to the chain, each request under a key of its own", async () => {
    made();
    const signed = { credentialId: "a", authenticatorData: "b", clientDataJSON: "c", signature: "d" };
    vi.spyOn(signing, "approveTerms").mockResolvedValue(signed);
    vi.spyOn(signing, "signPrepared").mockResolvedValue(signed);
    vi.spyOn(passkeys, "intendedOperation").mockReturnValue({} as never);
    world({ passkeys: 1, account: contract("A") });
    const base = globalThis.fetch;
    const keys: Record<string, string> = {};
    const state = (credentialId: string, role: string, ruleId: number | null) => ({ credentialId, role, kind: "PLATFORM", active: ruleId !== null, publicKey: "a2V5", ruleId, removed: false, current: ruleId !== null, addable: ruleId === null });
    const done = { operationId: UUID(8), executionId: UUID(9), transaction: { ...transaction("PENDING"), state: "CONFIRMED", finality: "CONFIRMED" } };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      const key = (init.headers as Record<string, string> | undefined)?.["idempotency-key"];
      if (key) keys[url] = key;
      if (url === "/v1/account/passkeys" && (init.method ?? "GET") === "GET") return json({ smartAccount: contract("A"), change: null, passkeys: [state("YQ", "OWNER", 0), state("Yg", "RECOVERY", null)] });
      if (url === "/v1/account/passkeys") return json({ credentialId: "Yg", role: "RECOVERY", kind: "PLATFORM", active: false });
      if (url === "/v1/account/recovery") return json({ operationId: UUID(8), kind: "ADD_PASSKEY", networkId: "ab".repeat(32), contract: contract("A"), function: "add_context_rule", summary: "x", credentialId: "YQ", signingPayload: "cGF5", publicKey: {}, expiresAt: LATER, rpId: "localhost", allowCredentials: [{ type: "public-key", id: "YQ" }], authorization: { unsignedEntry: "AAAA", networkPassphrase: "Test SDF Network ; September 2015", contextRuleIds: [0] } });
      if (url.endsWith("/signature")) return json(done);
      return base(url, init);
    }));
    view();
    await press("Add a backup passkey");
    await press("Confirm with this device");
    await press("Approve the backup");
    expect(await screen.findByText(/Backup passkey added/)).toBeTruthy();
    const sent = Object.entries(keys).filter(([url]) => url.endsWith("/signature") || url === "/v1/account/recovery").map(([, key]) => key);
    expect(sent).toHaveLength(2);
    expect(new Set(sent).size).toBe(2);
  });

  it("keeps a creation with no answer as being created, also after a reload, until it is checked", async () => {
    made();
    let lose = true;
    const { w, posts } = world();
    const answer = w.activate;
    w.activate = () => { if (lose) throw new TypeError("offline"); return answer(); };
    const first = view();
    await press("Create wallet");
    await screen.findByRole("button", { name: "Check on it" });
    expect(localStorage.getItem(FLAG)).toBe("1");
    first.unmount();
    view();
    await heading("Creating your wallet");
    expect(screen.queryByRole("button", { name: "Create wallet" })).toBeNull();
    // Nothing is sent by arriving.
    expect(posts().filter((u) => u === "/v1/me/activation")).toHaveLength(1);
    lose = false;
    await press("Check on it");
    await heading("Your wallet is ready");
    expect(localStorage.getItem(FLAG)).toBeNull();
  });

  it("only reads while a sent transaction is unresolved: checking on it sends nothing", async () => {
    const { posts } = world({ passkeys: 1, deployment: { executionId: UUID(3), transaction: transaction("UNKNOWN"), smartAccount: null } });
    view();
    await heading("Creating your wallet");
    await press("Check on it");
    expect(posts()).toEqual([]);
  });

  it("starts again with the passkey already there, without a second one", async () => {
    const { posts } = world({ passkeys: 1 });
    view();
    await press("Create wallet");
    await heading("Your wallet is ready");
    expect(posts()).toEqual(["/v1/me/activation"]);
  });

  it("offers nothing to create to somebody who has a wallet", async () => {
    const { posts } = world({ passkeys: 1, account: contract("A") });
    view();
    await heading("Your wallet is ready");
    expect(screen.queryByRole("button", { name: "Create wallet" })).toBeNull();
    expect(posts()).toEqual([]);
  });

  it("can be put off", async () => {
    world();
    view();
    await press("Later");
    expect(location.hash).toBe("#/");
  });
});

describe("the welcome after signing up", () => {
  const welcome = () => render(<SetUpPayments userId={ME} name="Ada" welcome />);

  it("moves on by itself after three seconds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    world();
    welcome();
    screen.getByRole("heading", { name: "Welcome, Ada" });
    await act(() => vi.advanceTimersByTimeAsync(3100));
    await heading("Create your wallet");
  });

  it("stays when the keyboard is in use", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    world();
    welcome();
    fireEvent.keyDown(window, { key: "Tab" });
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByRole("heading", { name: "Welcome, Ada" })).toBeTruthy();
  });

  it("stays where motion is reduced, and Continue works at once", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    world();
    welcome();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await heading("Create your wallet");
  });
});
