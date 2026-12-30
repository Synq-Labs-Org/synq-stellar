// @vitest-environment jsdom
/** Comprehensive unit and screen tests for welcome, email code, wallet proof, profile setup and security. Making a wallet is in setup.test.tsx. */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { walletLoginEntries, walletLoginMessage, type LinkChallengeDto, type LoginMethods, type WalletLoginText } from "@sync-stellar/schemas";
import { App } from "../src/App.tsx";
import { TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { NOBODY_ACCOUNT, formatCountdown, maskEmailLocal, validEmailInput, verifyLoginChallenge } from "../src/lib/signIn.ts";
import * as signing from "../src/lib/signing.ts";
import { setWalletLoader, WalletError, type WalletAdapter } from "../src/lib/walletAdapter.ts";
import { Auth } from "../src/views/Auth.tsx";
import { ChooseProfile } from "../src/views/ChooseProfile.tsx";
import { EmailCode } from "../src/views/EmailCode.tsx";
import { Security } from "../src/views/Security.tsx";
import { WalletSignIn } from "../src/views/WalletSignIn.tsx";
import { contract, json, refusal } from "./helpers.ts";

import { strkey } from "../src/lib/signing.ts";

const UUID = (n: number): string => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const WALLET_ADDR = strkey(6 << 3, new Uint8Array(32).fill(1));
const OTHER_ADDR = strkey(6 << 3, new Uint8Array(32).fill(2));
const NOW = Date.now();
const LATER = new Date(NOW + 5 * 60_000).toISOString();

const PROFILE = UUID(5);
const TARGET = "ab".repeat(32);
/** What the server sends, from the wording it shares with the browser. */
const loginText = (over: Partial<WalletLoginText> = {}): WalletLoginText => ({
  purpose: "SIGN_IN", origin: location.origin, address: WALLET_ADDR, networkPassphrase: TESTNET_PASSPHRASE, epoch: "2026-Q4", userId: null, step: null,
  challengeId: UUID(9), nonce: "n".repeat(64), expiresAt: LATER, ...over,
});
const goodSep53 = (over: Partial<WalletLoginText> = {}): string => walletLoginMessage(loginText(over));

const challengeDto = (payload: string, over: Partial<LinkChallengeDto> = {}): LinkChallengeDto => ({
  challengeId: UUID(9),
  method: "SEP53_MESSAGE",
  payload,
  networkPassphrase: TESTNET_PASSPHRASE,
  expiresAt: LATER,
  ...over,
});

/** Encode a minimal SEP-10 transaction XDR in bytes so we test the real XDR reader without needing stellar-sdk in web. */
function buildSep10Xdr(opts: {
  source?: string;
  seq?: bigint;
  opType?: number;
  opSource?: string;
  sigs?: number;
  maxTimeOffset?: number;
  entries?: [string, string][];
}): string {
  const parts: number[] = [];
  const u32 = (n: number) => parts.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  const u64 = (n: bigint) => { u32(Number((n >> 32n) & 0xffffffffn)); u32(Number(n & 0xffffffffn)); };
  const pad = (text: string) => {
    const bytes = new TextEncoder().encode(text);
    u32(bytes.length);
    for (const b of bytes) parts.push(b);
    for (let i = 0; i < (4 - (bytes.length % 4)) % 4; i++) parts.push(0);
  };
  const decodeStrkey = (addr: string): number[] => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = 0;
    let value = 0;
    const out: number[] = [];
    for (const ch of addr) {
      const idx = alphabet.indexOf(ch);
      if (idx < 0) throw new Error(`bad strkey ${addr}`);
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
    }
    return out.slice(1, 33);
  };
  const account = (addr: string) => { u32(0); parts.push(...decodeStrkey(addr)); };

  const nowSec = Math.floor(Date.parse(LATER) / 1000) - 300;
  const entries = opts.entries ?? walletLoginEntries(loginText());

  u32(2); // ENVELOPE_TYPE_TX
  account(opts.source ?? NOBODY_ACCOUNT);
  u32(100); // fee
  u64(opts.seq ?? 0n);
  u32(1); // PRECOND_TIME
  u64(BigInt(nowSec - 60));
  u64(BigInt(nowSec + (opts.maxTimeOffset ?? 300)));
  u32(0); // MEMO_NONE
  u32(entries.length);
  for (const [k, v] of entries) {
    u32(1); // has source
    account(opts.opSource ?? WALLET_ADDR);
    u32(opts.opType ?? 10); // MANAGE_DATA
    pad(k);
    u32(1); // has value
    pad(v);
  }
  u32(0); // ext
  u32(opts.sigs ?? 0);
  return btoa(String.fromCharCode(...parts));
}

function fakeWallet(over: Partial<WalletAdapter> = {}): WalletAdapter {
  return {
    name: "Fake Varial",
    connect: vi.fn(async () => ({ address: WALLET_ADDR, networkPassphrase: TESTNET_PASSPHRASE })),
    signMessage: vi.fn(async () => "c2ln"),
    signTransaction: vi.fn(async () => "eGRy"),
    signAuthEntry: vi.fn(async () => "YXV0aA"),
    ...over,
  };
}

type Call = { method: string; url: string; body: unknown; key: string | undefined };
function mockServer(handler: (call: Call) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      method: init.method ?? "GET",
      url,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      key: (init.headers as Record<string, string> | undefined)?.["idempotency-key"],
    };
    calls.push(call);
    return handler(call);
  }));
  return calls;
}

const sessionUser = (over: Partial<{ id: string; displayName: string; username: string | null }> = {}) => ({
  user: { id: UUID(1), displayName: "Sam", username: "sam", ...over },
  expiresAt: "2027-01-01T00:00:00.000Z",
});

const methodsData = (over: Partial<LoginMethods> = {}): LoginMethods => ({
  email: { id: UUID(10), masked: "a…@example.com", verifiedAt: "2026-12-20T10:00:00.000Z" },
  wallets: [],
  passkeys: 1,
  confirmWith: ["PASSKEY"],
  ...over,
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  location.hash = "";
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  location.hash = "";
});

describe("sign-in helpers", () => {
  it("validates email addresses, masks them and formats countdowns", () => {
    expect(validEmailInput("ada@example.com")).toBeNull();
    expect(validEmailInput("")).toMatch("Enter your email");
    expect(validEmailInput("not-an-email")).toMatch("valid email");
    expect(validEmailInput("a b@example.com")).toMatch("cannot be used");
    expect(maskEmailLocal("Ada@Example.COM")).toBe("A…@example.com");
    expect(formatCountdown(299)).toBe("4:59");
    expect(formatCountdown(-5)).toBe("0:00");
  });

  const step = { action: "LINK_WALLET", target: WALLET_ADDR } as const;
  const signedStep = { action: "LINK_WALLET", target: TARGET } as const;
  const check = (dto: LinkChallengeDto, purpose: "SIGN_IN" | "LINK" | "STEP_UP" = "SIGN_IN") => verifyLoginChallenge(dto, {
    origin: location.origin, address: WALLET_ADDR, networkPassphrase: TESTNET_PASSPHRASE, purpose, now: NOW, ...(purpose === "STEP_UP" ? { step } : {}),
  });

  it("accepts exactly the text this page asked for, for each purpose", () => {
    expect(() => check(challengeDto(goodSep53()))).not.toThrow();
    expect(() => check(challengeDto(goodSep53({ purpose: "LINK", userId: PROFILE })), "LINK")).not.toThrow();
    expect(() => check(challengeDto(goodSep53({ purpose: "STEP_UP", userId: PROFILE, step: signedStep })), "STEP_UP")).not.toThrow();
    for (const action of ["BUSINESS_ROLES", "BUSINESS_RECEIVING"] as const) {
      const bizStep = { action, target: `${UUID(1)}:${UUID(2)}:VIEWER` };
      const bizDto = challengeDto(goodSep53({ purpose: "STEP_UP", userId: PROFILE, step: { action, target: TARGET } }));
      expect(verifyLoginChallenge(bizDto, {
        origin: location.origin, address: WALLET_ADDR, networkPassphrase: TESTNET_PASSPHRASE, purpose: "STEP_UP", step: bizStep, now: NOW,
      }).summary).toContain(action === "BUSINESS_ROLES" ? "changing roles in a business" : "changing a business's receiving address");
    }
  });

  it("refuses a text for another site, network, wallet, purpose, change or time, and any added or altered word", () => {
    const other: [string, "SIGN_IN" | "LINK" | "STEP_UP"][] = [
      [goodSep53({ origin: "https://evil.example" }), "SIGN_IN"],
      [goodSep53({ networkPassphrase: "Public Global Stellar Network ; September 2015" }), "SIGN_IN"],
      [goodSep53({ address: OTHER_ADDR }), "SIGN_IN"],
      [goodSep53(), "LINK"],
      [goodSep53({ purpose: "LINK", userId: PROFILE }), "SIGN_IN"],
      [goodSep53({ purpose: "STEP_UP", userId: PROFILE, step: { action: "REMOVE_METHOD", target: TARGET } }), "STEP_UP"],
      [goodSep53({ challengeId: UUID(8) }), "SIGN_IN"],
      [goodSep53({ nonce: "send all my money to someone else".padEnd(64, " ") }), "SIGN_IN"],
      [goodSep53({ epoch: "1 and I agree to pay" }), "SIGN_IN"],
      [goodSep53({ expiresAt: new Date(NOW + 9 * 60_000).toISOString() }), "SIGN_IN"],
      [`${goodSep53()}\nPurpose: LINK_FUNDING_SOURCE`, "SIGN_IN"],
      [goodSep53().replace("SIGN_IN_TO_SYNC", "LINK_FUNDING_SOURCE"), "SIGN_IN"],
      [goodSep53().replace("moves no money", "moves some money"), "SIGN_IN"],
      [goodSep53().replaceAll("\n", "\r\n"), "SIGN_IN"],
      ["", "SIGN_IN"],
    ];
    for (const [text, purpose] of other) expect(() => check(challengeDto(text), purpose), text).toThrow(/CHALLENGE_REFUSED/);
    const past = new Date(NOW - 1000).toISOString();
    expect(() => check(challengeDto(goodSep53({ expiresAt: past }), { expiresAt: past }))).toThrow(/expired/);
    const far = new Date(NOW + 24 * 3_600_000).toISOString();
    expect(() => check(challengeDto(goodSep53({ expiresAt: far }), { expiresAt: far }))).toThrow(/too long/);
  });

  it("accepts a challenge transaction that can never be submitted, and refuses any other", () => {
    const sep10 = (opts: Parameters<typeof buildSep10Xdr>[0]) => () => check(challengeDto(buildSep10Xdr(opts), { method: "SEP10_TRANSACTION" }));
    const entries = walletLoginEntries(loginText());
    expect(sep10({})).not.toThrow();
    expect(sep10({ seq: 1n })).toThrow(/sequence number 0/);
    expect(sep10({ source: WALLET_ADDR })).toThrow(/could be submitted/);
    expect(sep10({ opType: 1 })).toThrow(/move money/);
    expect(sep10({ opSource: OTHER_ADDR })).toThrow(/different wallet address/);
    expect(sep10({ sigs: 1 })).toThrow(/already signed/);
    expect(sep10({ maxTimeOffset: 9000 })).toThrow(/time limit/);
    expect(sep10({ entries: [...entries, ["config.memo_required", "1"]] })).toThrow(/CHALLENGE_REFUSED/);
    expect(sep10({ entries: entries.slice(0, -1) })).toThrow(/CHALLENGE_REFUSED/);
    expect(sep10({ entries: walletLoginEntries(loginText({ purpose: "LINK", userId: PROFILE })) })).toThrow(/CHALLENGE_REFUSED/);
    expect(sep10({ entries: walletLoginEntries(loginText({ origin: "https://evil.example" })) })).toThrow(/CHALLENGE_REFUSED/);
  });
});

describe("welcome screen options", () => {
  it("shows email, wallet and passkey when both options are on", async () => {
    const calls = mockServer((c) => c.url === "/v1/auth/options" ? json({ email: true, wallet: true }) : refusal("UNAUTHENTICATED", 401));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    expect(await screen.findByRole("button", { name: "Continue with email" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect an existing wallet" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in with passkey" })).toBeTruthy();
    expect(screen.queryByLabelText("Username")).toBeNull();
    expect(calls[0]!.url).toBe("/v1/auth/options");
  });

  it("shows only email and passkey when wallet is off", async () => {
    mockServer((c) => c.url === "/v1/auth/options" ? json({ email: true, wallet: false }) : refusal("UNAUTHENTICATED", 401));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    expect(await screen.findByRole("button", { name: "Continue with email" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect an existing wallet" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in with passkey" })).toBeTruthy();
  });

  it("keeps passkey sign-in and legacy sign-up working when both are off", async () => {
    mockServer((c) => c.url === "/v1/auth/options" ? json({ email: false, wallet: false }) : refusal("UNAUTHENTICATED", 401));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    expect(await screen.findByLabelText("Username")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in with passkey" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue with email" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect an existing wallet" })).toBeNull();
  });

  it("keeps passkey sign-in working if options cannot be read", async () => {
    mockServer(() => refusal("CAPABILITY_UNAVAILABLE", 503));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    expect(await screen.findByText(/Other sign-in options could not be loaded/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in with passkey" })).toBeTruthy();
    expect(screen.getByLabelText("Username")).toBeTruthy();
  });

  it("shows who invited them when opened with an invite link", async () => {
    const token = "t".repeat(43);
    mockServer((c) => c.url === "/v1/auth/options"
      ? json({ email: true, wallet: true })
      : json({ person: { userId: UUID(2), username: "asha", displayName: "Asha", photo: null, relation: "NONE", requestId: null, chatId: null } }));
    render(<Auth notice={null} invite={token} onSignedIn={() => {}} />);
    expect(await screen.findByText("You are invited to Sync")).toBeTruthy();
    expect(await screen.findByText(/After you choose a username, a contact request goes to/)).toBeTruthy();
  });
});

describe("email code sign-in", () => {
  it("validates, masks, handles paste with no auto-submit, and keeps nothing in storage or URL", async () => {
    const onResult = vi.fn();
    const calls = mockServer((c) => {
      if (c.url === "/v1/auth/email/start") return json({ challengeId: UUID(5), expiresInSeconds: 300, resendAfterSeconds: 60 });
      if (c.url === "/v1/auth/email/verify") return json({ result: "SIGNED_IN", session: sessionUser() });
      throw new Error(`unexpected ${c.url}`);
    });
    render(<EmailCode purpose="SIGN_IN" onResult={onResult} />);

    // Bad email refused locally.
    await userEvent.type(screen.getByLabelText("Email address"), "bad email");
    await userEvent.click(screen.getByRole("button", { name: "Send code" }));
    expect(screen.getByRole("alert").textContent).toContain("valid email");
    expect(calls).toHaveLength(0);

    // Good email sends once and masks it without revealing existence.
    await userEvent.clear(screen.getByLabelText("Email address"));
    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Send code" }));

    const codeInput = await screen.findByLabelText("Six-digit code") as HTMLInputElement;
    expect(document.activeElement).toBe(codeInput);
    expect(codeInput.getAttribute("inputmode")).toBe("numeric");
    expect(codeInput.getAttribute("autocomplete")).toBe("one-time-code");
    expect(screen.getByText(/If this address can be used, we are sending a six-digit code to/)).toBeTruthy();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(location.href).not.toContain("ada");

    // Paste strips non-digits and does NOT auto-submit.
    fireEvent.paste(codeInput, { clipboardData: { getData: () => "123-456" } });
    expect(codeInput.value).toBe("123456");
    expect(calls.filter((c) => c.url === "/v1/auth/email/verify")).toHaveLength(0);
    expect(onResult).not.toHaveBeenCalled();

    // Explicit submit signs in.
    await userEvent.click(screen.getByRole("button", { name: "Verify code" }));
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("handles countdown, resend, expiry, change email, wrong code and rate limits", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let verifyAnswer: () => Response = () => refusal("CODE_INVALID", 400);
    const calls = mockServer((c) => {
      if (c.url === "/v1/auth/email/start") return json({ challengeId: UUID(5), expiresInSeconds: 10, resendAfterSeconds: 5 });
      if (c.url === "/v1/auth/email/resend") return json({ challengeId: UUID(6), expiresInSeconds: 10, resendAfterSeconds: 5 });
      if (c.url === "/v1/auth/email/verify") return verifyAnswer();
      throw new Error(`unexpected ${c.url}`);
    });
    render(<EmailCode purpose="SIGN_IN" onResult={() => {}} />);

    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Send code" }));
    const codeInput = await screen.findByLabelText("Six-digit code");
    expect((screen.getByRole("button", { name: /Send a new code/ }) as HTMLButtonElement).disabled).toBe(true);

    // Wrong code message in plain words.
    await userEvent.type(codeInput, "111111");
    await userEvent.click(screen.getByRole("button", { name: "Verify code" }));
    expect((await screen.findByRole("alert")).textContent).toContain("wrong, already used, or expired");

    // Rate limited message.
    verifyAnswer = () => refusal("RATE_LIMITED", 429);
    await userEvent.click(screen.getByRole("button", { name: "Verify code" }));
    expect(await screen.findByText(/Too many attempts/)).toBeTruthy();

    // Resend enables after countdown.
    await act(() => vi.advanceTimersByTimeAsync(5500));
    const resendBtn = screen.getByRole("button", { name: "Send a new code" }) as HTMLButtonElement;
    expect(resendBtn.disabled).toBe(false);
    await userEvent.click(resendBtn);
    await vi.waitFor(() => expect(calls.some((c) => c.url === "/v1/auth/email/resend")).toBe(true));

    // Expiry disables verify.
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(screen.getByText(/This code has expired/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Verify code" }) as HTMLButtonElement).disabled).toBe(true);

    // Change email returns to address step and focuses input.
    await userEvent.click(screen.getByRole("button", { name: "Change email" }));
    const emailInput = await screen.findByLabelText("Email address");
    expect(document.activeElement).toBe(emailInput);
  });

  it("returns politely to the address step after a reload", async () => {
    mockServer(() => json({ challengeId: UUID(5), expiresInSeconds: 300, resendAfterSeconds: 60 }));
    const { unmount } = render(<EmailCode purpose="SIGN_IN" onResult={() => {}} />);
    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Send code" }));
    await screen.findByLabelText("Six-digit code");
    unmount();
    render(<EmailCode purpose="SIGN_IN" onResult={() => {}} />);
    expect(screen.getByLabelText("Email address")).toBeTruthy();
    expect(screen.queryByLabelText("Six-digit code")).toBeNull();
  });

  it("sends only once on double-click during slow network", async () => {
    let release!: () => void;
    const calls = mockServer(() => new Promise<Response>((resolve) => {
      release = () => resolve(json({ challengeId: UUID(5), expiresInSeconds: 300, resendAfterSeconds: 60 }));
    }));
    render(<EmailCode purpose="SIGN_IN" onResult={() => {}} />);
    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.com");
    const btn = screen.getByRole("button", { name: "Send code" });
    await userEvent.dblClick(btn);
    expect(calls).toHaveLength(1);
    await act(async () => { release(); });
    expect(await screen.findByLabelText("Six-digit code")).toBeTruthy();
  });

  it("shows a network error plainly when the server cannot be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    render(<EmailCode purpose="SIGN_IN" onResult={() => {}} />);
    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Send code" }));
    expect((await screen.findByRole("alert")).textContent).toContain("No response from the server");
  });
});

describe("wallet sign-in", () => {
  it("refuses a wrong challenge from the server without asking the wallet to sign", async () => {
    const wallet = fakeWallet();
    setWalletLoader(async () => wallet);
    mockServer(() => json(challengeDto(goodSep53().replace("SIGN_IN_TO_SYNC", "LINK_FUNDING_SOURCE"))));
    render(<WalletSignIn purpose="SIGN_IN" onResult={() => {}} />);
    expect(screen.getByText(/Signing moves no money/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Connect Varial (Freighter)" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Refused to sign:");
    expect(wallet.signMessage).not.toHaveBeenCalled();
    expect(wallet.signTransaction).not.toHaveBeenCalled();
  });

  it("handles no wallet, wrong network, rejection and account changed midway", async () => {
    // No wallet installed
    setWalletLoader(async () => fakeWallet({ connect: async () => { throw new WalletError("UNAVAILABLE"); } }));
    mockServer(() => json(challengeDto(goodSep53())));
    const { rerender } = render(<WalletSignIn purpose="SIGN_IN" onResult={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Connect Varial (Freighter)" }));
    expect(await screen.findByText(/No wallet could be reached/)).toBeTruthy();

    // Wrong network
    setWalletLoader(async () => fakeWallet({ connect: async () => ({ address: WALLET_ADDR, networkPassphrase: "Public" }) }));
    rerender(<WalletSignIn key="net" purpose="SIGN_IN" onResult={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Connect Varial (Freighter)" }));
    expect(await screen.findByText(/Switch it to Testnet/)).toBeTruthy();

    // Rejected
    setWalletLoader(async () => fakeWallet({ signMessage: async () => { throw new WalletError("REFUSED"); } }));
    rerender(<WalletSignIn key="ref" purpose="SIGN_IN" onResult={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Connect Varial (Freighter)" }));
    await userEvent.click(await screen.findByRole("button", { name: "Sign to continue" }));
    expect(await screen.findByText(/wallet did not sign/)).toBeTruthy();

    // Account changed midway clears stale challenge
    setWalletLoader(async () => fakeWallet({ signMessage: async () => { throw new WalletError("ACCOUNT"); } }));
    rerender(<WalletSignIn key="acc" purpose="SIGN_IN" onResult={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Connect Varial (Freighter)" }));
    await userEvent.click(await screen.findByRole("button", { name: "Sign to continue" }));
    expect(await screen.findByText(/another account/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign to continue" })).toBeNull();
  });

  it("signs a verified message once even on double-click", async () => {
    const wallet = fakeWallet();
    setWalletLoader(async () => wallet);
    const onResult = vi.fn();
    let release!: () => void;
    const calls = mockServer((c) => {
      if (c.url === "/v1/auth/wallet/challenge") return json(challengeDto(goodSep53()));
      return new Promise<Response>((resolve) => {
        release = () => resolve(json({ result: "SIGNED_IN", session: sessionUser() }));
      });
    });
    render(<WalletSignIn purpose="SIGN_IN" onResult={onResult} />);
    await userEvent.click(screen.getByRole("button", { name: "Connect Varial (Freighter)" }));
    const signBtn = await screen.findByRole("button", { name: "Sign to continue" });
    await userEvent.dblClick(signBtn);
    await act(async () => { release(); });
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    expect(calls.filter((c) => c.url === "/v1/auth/wallet/verify")).toHaveLength(1);
    expect(wallet.signMessage).toHaveBeenCalledTimes(1);
  });
});

describe("profile setup and landing with no wallet", () => {
  it("submits username, display name and invite once, and keeps text on taken username", async () => {
    const token = "t".repeat(43);
    let failTaken = true;
    const onComplete = vi.fn();
    const calls = mockServer((c) => {
      if (c.url.startsWith("/v1/invite-links/")) return json({ person: { userId: UUID(2), username: "asha", displayName: "Asha", photo: null, relation: "NONE", requestId: null, chatId: null } });
      if (c.url.startsWith("/v1/usernames/")) return json({ status: "AVAILABLE" });
      if (c.url === "/v1/me/profile") return failTaken ? refusal("USERNAME_TAKEN", 409) : json({ userId: UUID(1), username: "sam", displayName: "Sam", photo: null });
      throw new Error(`unexpected ${c.url}`);
    });
    render(<ChooseProfile invite={token} onComplete={onComplete} onSignOut={() => {}} />);
    await screen.findByText(/Finishing sends/);
    await userEvent.type(screen.getByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(screen.getByText("@sam is available.")).toBeTruthy());
    await userEvent.type(screen.getByLabelText("Display name"), "Sam");
    await userEvent.click(screen.getByRole("button", { name: "Continue to Sync" }));
    expect((await screen.findByRole("alert")).textContent).toContain("taken");
    expect((screen.getByLabelText("Display name") as HTMLInputElement).value).toBe("Sam");

    failTaken = false;
    await userEvent.clear(screen.getByLabelText("Username"));
    await userEvent.type(screen.getByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(screen.getByText("@sam is available.")).toBeTruthy());
    await userEvent.click(screen.getByRole("button", { name: "Continue to Sync" }));
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(calls.filter((c) => c.url === "/v1/me/profile").at(-1)!.body).toEqual({ username: "sam", displayName: "Sam", invite: token });
  });

  it("says in place that a display name is kept for Sync, until it is changed", async () => {
    const onComplete = vi.fn();
    mockServer((c) => {
      if (c.url.startsWith("/v1/usernames/")) return json({ status: "AVAILABLE" });
      if (c.url === "/v1/me/profile") return refusal("DISPLAY_NAME_RESERVED", 400);
      throw new Error(`unexpected ${c.url}`);
    });
    render(<ChooseProfile onComplete={onComplete} onSignOut={() => {}} />);
    await userEvent.type(screen.getByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(screen.getByText("@sam is available.")).toBeTruthy());
    const field = screen.getByLabelText("Display name");
    const go = screen.getByRole("button", { name: "Continue to Sync" }) as HTMLButtonElement;
    await userEvent.type(field, "Sync Support");
    await userEvent.click(go);
    const message = "This name is kept for Sync. Please choose another.";
    await screen.findByText(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(go.disabled).toBe(true);
    await userEvent.type(field, " Sam");
    expect(screen.queryByText(message)).toBeNull();
    expect(go.disabled).toBe(false);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("sends a new email member to ChooseProfile, then arrives at home with No wallet yet", async () => {
    mockServer((c) => {
      if (c.url === "/v1/auth/session") return json(sessionUser({ displayName: "New member", username: null }));
      if (c.url.startsWith("/v1/usernames/")) return json({ status: "AVAILABLE" });
      if (c.url === "/v1/me/profile") return json({ userId: UUID(1), username: "sam", displayName: "Sam", photo: null });
      if (c.url === "/v1/groups") return json({ groups: [] });
      if (c.url === "/v1/account") return json({ smartAccount: null, passkeys: [], deployment: null });
      if (c.url === "/v1/me") return json({ userId: UUID(1), username: "sam", displayName: "Sam", photo: null });
      if (c.url === "/v1/capabilities") return json({ capabilities: [] });
      return json({ contacts: [], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, notices: [], cursor: "0" });
    });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Choose your name" })).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(screen.getByText("@sam is available.")).toBeTruthy());
    await userEvent.type(screen.getByLabelText("Display name"), "Sam");
    await userEvent.click(screen.getByRole("button", { name: "Continue to Sync" }));
    // A wallet is offered once, and may be put off.
    expect(await screen.findByRole("heading", { name: "Welcome, Sam" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("heading", { name: "Create your wallet" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(await screen.findByText("No wallet yet.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Create wallet" }).getAttribute("href")).toBe("#/setup");
  });

  it("still lets older pre-username members put off choosing a username", async () => {
    mockServer((c) => {
      if (c.url === "/v1/auth/session") return json(sessionUser({ displayName: "Ada", username: null }));
      if (c.url === "/v1/groups") return json({ groups: [] });
      if (c.url === "/v1/me") return json({ userId: UUID(1), username: null, displayName: "Ada", photo: null });
      if (c.url === "/v1/account") return json({ smartAccount: contract("A"), passkeys: [], deployment: null });
      if (c.url === "/v1/capabilities") return json({ capabilities: [] });
      return json({ contacts: [], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, notices: [], cursor: "0" });
    });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Choose your username" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(await screen.findByText("You have no username yet, so nobody can find you.")).toBeTruthy();
  });
});

describe("security page", () => {
  it("prevents removing the last way in and states what email can and cannot do", async () => {
    mockServer((c) => {
      if (c.url === "/v1/me/login-methods") return json(methodsData({ passkeys: 0, wallets: [], confirmWith: ["EMAIL"] }));
      if (c.url === "/v1/me/sessions") return json({ sessions: [{ id: UUID(20), method: "EMAIL", platform: "Safari on Mac", createdAt: "2026-12-23T10:00:00.000Z", expiresAt: LATER, current: true }] });
      throw new Error(`unexpected ${c.url}`);
    });
    render(<Security onSignOut={() => {}} />);
    expect(await screen.findByText(/It cannot move money, approve payments, or replace a lost passkey/)).toBeTruthy();
    expect(await screen.findByText(/Your last way to sign in cannot be removed/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Remove email sign-in" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("changes email after fresh proof for that exact address, and manages sessions", async () => {
    const onSignOut = vi.fn();
    let currentMethods = methodsData({ passkeys: 1, wallets: [], confirmWith: ["PASSKEY"] });
    vi.spyOn(signing, "login").mockResolvedValue({
      challengeId: UUID(30),
      credential: { type: "ASSERTION", credentialId: "a", clientDataJSON: "b", authenticatorData: "c", signature: "d" },
    });
    const calls = mockServer((c) => {
      if (c.url === "/v1/me/login-methods") return json(currentMethods);
      if (c.url === "/v1/me/sessions") return json({ sessions: [
        { id: UUID(20), method: "PASSKEY", platform: "Chrome on Mac", createdAt: "2026-12-23T10:00:00.000Z", expiresAt: LATER, current: true },
        { id: UUID(21), method: "EMAIL", platform: "iPhone", createdAt: "2026-12-22T10:00:00.000Z", expiresAt: LATER, current: false },
      ] });
      if (c.url === "/v1/auth/step-up/challenge") return json({ challengeId: UUID(30), publicKey: {}, expiresAt: LATER });
      if (c.url === "/v1/auth/step-up/verify") return json({ ok: true });
      if (c.url === "/v1/auth/email/start") return json({ challengeId: UUID(31), expiresInSeconds: 300, resendAfterSeconds: 60 });
      if (c.url === "/v1/auth/email/verify") {
        currentMethods = methodsData({ email: { id: UUID(11), masked: "n…@example.com", verifiedAt: LATER } });
        return json({ result: "LINKED", methods: currentMethods });
      }
      if (c.url === `/v1/me/sessions/${UUID(21)}` && c.method === "DELETE") return json({ ok: true });
      if (c.url === "/v1/auth/logout-all") return json({ ok: true });
      throw new Error(`unexpected ${c.method} ${c.url}`);
    });
    render(<Security onSignOut={onSignOut} />);

    await userEvent.click(await screen.findByRole("button", { name: "Change email" }));
    await userEvent.type(screen.getByLabelText("New email address"), "new@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await userEvent.click(await screen.findByRole("button", { name: "Confirm with passkey" }));
    expect(calls.find((c) => c.url === "/v1/auth/step-up/challenge")!.body).toEqual({ step: { action: "CHANGE_EMAIL", target: "new@example.com" } });

    await userEvent.click(await screen.findByRole("button", { name: "Send code" }));
    await userEvent.type(await screen.findByLabelText("Six-digit code"), "654321");
    await userEvent.click(screen.getByRole("button", { name: "Save new email" }));
    expect(await screen.findByText("Email address changed.")).toBeTruthy();
    expect(screen.getByText("n…@example.com")).toBeTruthy();

    // End another session
    await userEvent.click(screen.getByRole("button", { name: "End session from iPhone" }));
    const group = screen.getByRole("group", { name: "End session from iPhone" });
    await userEvent.click(within(group).getByRole("button", { name: "End session" }));
    await vi.waitFor(() => expect(calls.some((c) => c.url === `/v1/me/sessions/${UUID(21)}` && c.method === "DELETE")).toBe(true));

    // Sign out everywhere
    await userEvent.click(screen.getByRole("button", { name: "Sign out everywhere" }));
    const allGroup = screen.getByRole("group", { name: "Sign out everywhere" });
    await userEvent.click(within(allGroup).getByRole("button", { name: "Sign out everywhere" }));
    await vi.waitFor(() => expect(onSignOut).toHaveBeenCalledTimes(1));
  });

  it("links a wallet and removes a method only after fresh step-up proof for each", async () => {
    const wallet = fakeWallet();
    setWalletLoader(async () => wallet);
    let current = methodsData({ passkeys: 1, wallets: [], confirmWith: ["PASSKEY"] });
    vi.spyOn(signing, "login").mockResolvedValue({
      challengeId: UUID(40),
      credential: { type: "ASSERTION", credentialId: "a", clientDataJSON: "b", authenticatorData: "c", signature: "d" },
    });
    const calls = mockServer((c) => {
      if (c.url === "/v1/me/login-methods" && c.method === "GET") return json(current);
      if (c.url === `/v1/me/login-methods/${UUID(12)}` && c.method === "DELETE") {
        current = methodsData({ passkeys: 1, wallets: [], confirmWith: ["PASSKEY"] });
        return json(current);
      }
      if (c.url === "/v1/me/sessions") return json({ sessions: [
        { id: UUID(20), method: "PASSKEY", platform: "Chrome on Mac", createdAt: "2026-12-23T10:00:00.000Z", expiresAt: LATER, current: true },
      ] });
      if (c.url === "/v1/auth/step-up/challenge") return json({ challengeId: UUID(40), publicKey: {}, expiresAt: LATER });
      if (c.url === "/v1/auth/step-up/verify") return json({ ok: true });
      if (c.url === "/v1/auth/wallet/challenge") return json(challengeDto(goodSep53({ purpose: "LINK", userId: PROFILE })));
      if (c.url === "/v1/auth/wallet/verify") {
        current = methodsData({ passkeys: 1, wallets: [{ id: UUID(12), address: WALLET_ADDR, verifiedAt: LATER }], confirmWith: ["PASSKEY", "WALLET"] });
        return json({ result: "LINKED", methods: current });
      }
      throw new Error(`unexpected ${c.method} ${c.url}`);
    });
    render(<Security onSignOut={() => {}} />);

    // Add wallet
    await userEvent.click(await screen.findByRole("button", { name: "Add wallet" }));
    await userEvent.click(await screen.findByRole("button", { name: "Confirm with passkey" }));
    await userEvent.click(await screen.findByRole("button", { name: "Load message to sign" }));
    const verifyRegion = screen.getByRole("region", { name: "Prove wallet control" });
    await userEvent.click(within(verifyRegion).getByRole("button", { name: "Add wallet" }));
    await vi.waitFor(() => expect(screen.getByText(WALLET_ADDR)).toBeTruthy());

    // Remove the linked wallet
    const removeBtn = screen.getByRole("button", { name: /Remove login wallet/ });
    await userEvent.click(removeBtn);
    const group = screen.getByRole("group", { name: /Remove login wallet/ });
    await userEvent.click(within(group).getByRole("button", { name: "Continue" }));
    await userEvent.click(await screen.findByRole("button", { name: "Confirm with passkey" }));
    await vi.waitFor(() => expect(calls.some((c) => c.url === `/v1/me/login-methods/${UUID(12)}` && c.method === "DELETE")).toBe(true));

    const stepBodies = calls.filter((c) => c.url === "/v1/auth/step-up/challenge").map((c) => c.body);
    expect(stepBodies).toEqual([
      { step: { action: "LINK_WALLET", target: WALLET_ADDR } },
      { step: { action: "REMOVE_METHOD", target: UUID(12) } },
    ]);
  });
});
