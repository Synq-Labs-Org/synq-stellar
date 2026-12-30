// @vitest-environment jsdom
/** Every state of the passkey screen, on fixture answers. The signing check against real server operations is in
 * tests/integration/identity-api/passkeys-view.integration.test.ts. */
import { passkeyAdditionText, type AccountOperation, type PasskeyList, type PasskeyState } from "@sync-stellar/schemas";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import { TESTNET_NETWORK_ID } from "../src/lib/network.ts";
import { toBase64Url } from "../src/lib/signing.ts";
import { contract, json, refusal, signature, TX } from "./helpers.ts";

const signed = vi.hoisted(() => ({ sign: vi.fn(), register: vi.fn(), prove: vi.fn() }));
vi.mock("../src/lib/signing.ts", async (original) => ({ ...await original<object>(), signPrepared: signed.sign, register: signed.register, approveTerms: signed.prove }));

const USER = { user: { id: "44444444-4444-4444-8444-444444444444", displayName: "Ada" }, expiresAt: "2027-01-01T00:00:00.000Z" };
const ACCOUNT = contract("A");
const OP = "33333333-3333-4333-8333-333333333333";
const id = (n: number) => toBase64Url(new Uint8Array(16).fill(n));
const key = (n: number) => toBase64Url(new Uint8Array(65).fill(n).fill(4, 0, 1));
const passkey = (n: number, ruleId: number | null, extra: Partial<PasskeyState> = {}): PasskeyState => ({
  credentialId: id(n), role: n === 1 ? "OWNER" : "RECOVERY", kind: "PLATFORM", active: ruleId !== null, publicKey: key(n), ruleId,
  removed: false, current: n === 1 && ruleId !== null, addable: ruleId === null && !extra.removed, ...extra,
});
const change = (kind: "ADD_PASSKEY" | "REMOVE_PASSKEY", subject: number, signer: number, finality: "CONFIRMED" | "UNKNOWN" | "FAILED"): PasskeyList["change"] => ({
  operationId: OP, executionId: USER.user.id, kind, passkeyId: id(subject), signerCredentialId: id(signer),
  transaction: { state: finality === "CONFIRMED" ? "CONFIRMED" : finality, finality, txHash: TX, ledger: null } as NonNullable<PasskeyList["change"]>["transaction"], settledFromChain: null, cannotSettle: false,
});
const operation = (kind: "ADD_PASSKEY" | "REMOVE_PASSKEY", signer: number, ruleId: number): AccountOperation => ({
  operationId: OP, kind, networkId: TESTNET_NETWORK_ID, contract: ACCOUNT, function: kind === "ADD_PASSKEY" ? "add_context_rule" : "remove_context_rule",
  summary: "fixture summary", credentialId: id(signer), signingPayload: "cGF5bG9hZA", publicKey: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  rpId: "localhost", allowCredentials: [{ type: "public-key", id: id(signer) }],
  authorization: { unsignedEntry: "AAAA", networkPassphrase: "Test SDF Network ; September 2015", contextRuleIds: [ruleId] },
});

/** The server's answers. `list` is read on every GET, so a test can move it on. */
function server(first: Partial<PasskeyList>, answers: Record<string, () => Response> = {}) {
  const state = { list: { smartAccount: ACCOUNT, passkeys: [], change: null, ...first } as PasskeyList };
  const posts: [string, unknown][] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === "POST") posts.push([url, init.body ? JSON.parse(init.body as string) : null]);
    const answer = answers[url];
    if (answer && (init.method === "POST" || url !== "/v1/account/passkeys")) return answer();
    if (url === "/v1/auth/session") return json(USER);
    if (url === "/v1/groups") return json({ groups: [] });
    if (url === "/v1/account") return json({ smartAccount: state.list.smartAccount, passkeys: [], deployment: null });
    if (url === "/v1/account/passkeys") return json(state.list);
    throw new Error(`unexpected ${url}`);
  }));
  return { state, posts };
}
const open = async () => {
  location.hash = "#/account";
  render(<App />);
  await screen.findByText(ACCOUNT);
  await screen.findAllByRole("article");
};
const button = (name: string | RegExp) => screen.queryByRole("button", { name }) as HTMLButtonElement | null;
const steps = () => within(screen.getByRole("list")).getAllByRole("listitem").map((li) => li.dataset.done);
const SIGNATURE_URL = `/v1/account/operations/${OP}/signature`;

beforeEach(() => { signed.sign.mockReset().mockResolvedValue(signature); signed.register.mockReset(); signed.prove.mockReset().mockResolvedValue(signature); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); location.hash = ""; });

describe("the passkey screen", () => {
  it("shows a dashed block when there is one passkey, and offers no replacement or removal", async () => {
    server({ passkeys: [passkey(1, 0)] });
    await open();
    const missing = screen.getByRole("article", { name: "No second passkey" });
    expect(missing.className).toContain("passkey-missing");
    expect(missing.textContent).toContain("you lose access. Nobody can restore it.");
    expect(screen.getByRole("article", { name: "First passkey" }).textContent).toContain("Current:");
    expect(button("Add a second passkey")).not.toBeNull();
    expect(button("Replace")).toBeNull();
    expect(button(/Remove/)).toBeNull();
  });

  it("never gives a removed passkey's title to another one", async () => {
    server({ passkeys: [passkey(1, null, { removed: true }), passkey(2, 1), passkey(3, 2)] });
    await open();
    expect(screen.queryByRole("article", { name: "First passkey" })).toBeNull();
    expect(screen.getByRole("article", { name: "Second passkey" }).textContent).toContain(id(2).slice(0, 8));
    expect(screen.getByRole("article", { name: "Third passkey" }).textContent).toContain(id(3).slice(0, 8));
  });

  it("stores a new passkey only once a working one approves it, then shows the change before signing", async () => {
    const stored = { credentialId: id(2), role: "RECOVERY", kind: "PLATFORM", active: false };
    const { state, posts } = server({ passkeys: [passkey(1, 0)] }, {
      "/v1/account/passkeys/challenge": () => json({ challengeId: OP, publicKey: {}, expiresAt: "2027-01-01T00:00:00.000Z" }),
      "/v1/account/passkeys": () => { state.list = { ...state.list, passkeys: [passkey(1, 0), passkey(2, null)] }; return json(stored); },
      "/v1/account/recovery": () => json(operation("ADD_PASSKEY", 1, 0)),
      [SIGNATURE_URL]: () => {
        state.list = { ...state.list, passkeys: [passkey(1, 0), passkey(2, 1)], change: change("ADD_PASSKEY", 2, 1, "CONFIRMED") };
        return json({ operationId: OP, executionId: USER.user.id, transaction: state.list.change!.transaction });
      },
    });
    signed.register.mockResolvedValue({ challengeId: OP, credential: { type: "REGISTRATION", credentialId: id(2), clientDataJSON: "aa", attestationObject: "bb" } });
    await open();
    await userEvent.click(button("Add a second passkey")!);
    await screen.findByRole("button", { name: "Approve with an existing passkey" });
    expect(posts.map(([url]) => url)).toEqual(["/v1/account/passkeys/challenge"]);
    expect(document.body.textContent).toContain("If you do not recognise this one, do not add it.");
    await userEvent.click(button("Approve with an existing passkey")!);
    await screen.findByText("fixture summary");
    // The challenge is the digest of this registration, asked of the working passkey only; no further proof is needed.
    const text = passkeyAdditionText(OP, { credentialId: id(2), clientDataJSON: "aa", attestationObject: "bb" });
    expect(signed.prove.mock.calls).toEqual([[toBase64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), [id(1)]]]);
    expect(posts[1]![1]).toMatchObject({ approval: signature });
    expect(signed.sign).not.toHaveBeenCalled();
    await userEvent.click(button(/^Sign with passkey/)!);
    await screen.findByRole("article", { name: "Second passkey" });
    expect(signed.sign.mock.calls[0]![0].invocation.function).toBe("add_context_rule");
    expect(posts.map(([url]) => url)).toEqual(["/v1/account/passkeys/challenge", "/v1/account/passkeys", "/v1/account/recovery", SIGNATURE_URL]);
    expect(screen.queryByRole("article", { name: "No second passkey" })).toBeNull();
  });

  it("adds a passkey made earlier only after it has been used here, warning about one not recognised", async () => {
    const { posts } = server({ passkeys: [passkey(1, 0), passkey(2, null)] }, { "/v1/account/recovery": () => json(operation("ADD_PASSKEY", 1, 0)) });
    signed.prove.mockRejectedValueOnce(new Error("PASSKEY_CANCELLED"));
    await open();
    const block = screen.getByRole("article", { name: "Passkey not added yet" });
    expect(block.textContent).toContain("cannot sign in");
    expect(block.textContent).toContain("If you do not recognise this one, do not add it.");
    await userEvent.click(button("Finish adding it")!);
    await screen.findByText(/cancelled or timed out/);
    expect(posts).toEqual([]);
    await userEvent.click(button("Finish adding it")!);
    await screen.findByText("fixture summary");
    expect(signed.prove.mock.calls[1]![1]).toEqual([id(2)]);
    expect(posts).toEqual([["/v1/account/recovery", { signerCredentialId: id(1), addCredentialId: id(2) }]]);
  });

  it("does not offer a passkey it cannot tell was never added", async () => {
    server({ passkeys: [passkey(1, 0), passkey(2, null, { addable: false })] });
    await open();
    expect(screen.getByRole("article", { name: "Passkey not on your account" }).textContent).toContain("It is not known whether");
    expect(button("Finish adding it")).toBeNull();
  });

  it("says how a change the network stopped reporting on was settled, and lets the member carry on", async () => {
    server({ passkeys: [passkey(1, 0), passkey(2, null)], change: { ...change("ADD_PASSKEY", 2, 1, "UNKNOWN")!, settledFromChain: "NOT_APPLIED" } });
    await open();
    expect(document.body.textContent).toContain("your account's rules show it was not made");
    expect(screen.queryByText(/It is not known yet whether/)).toBeNull();
    expect(document.body.textContent).not.toContain("being resolved");
    expect(screen.getByRole("link", { name: /Transaction/ })).toBeTruthy();
    expect(button("Finish adding it")!.disabled).toBe(false);
  });

  it("starts a replacement, signed by the passkey that stays", async () => {
    const { posts } = server({ passkeys: [passkey(1, 0), passkey(2, 1), passkey(3, null)] }, {
      "/v1/account/rotation": () => json({ operation: operation("ADD_PASSKEY", 2, 1) }),
    });
    await open();
    await userEvent.click(within(screen.getByRole("article", { name: "First passkey" })).getByRole("button", { name: "Replace" }));
    expect(steps()).toEqual(["false", "false"]);
    await userEvent.click(button(/^Use passkey/)!);
    await screen.findByText("fixture summary");
    expect(posts).toEqual([["/v1/account/rotation", { signerCredentialId: id(2), oldCredentialId: id(1), replacementCredentialId: id(3) }]]);
    expect(button(/Remove/)).toBeNull();
  });

  it("continues a replacement after the page was closed, at step 2", async () => {
    const { posts } = server({ passkeys: [passkey(1, 0), passkey(2, 1), passkey(3, 2)], change: change("ADD_PASSKEY", 3, 2, "CONFIRMED") }, {
      "/v1/account/rotation": () => json({ operation: operation("REMOVE_PASSKEY", 2, 1) }),
    });
    await open();
    expect(steps()).toEqual(["true", "false"]);
    expect(button("Replace")).toBeNull();
    await userEvent.click(button("Sign step 2")!);
    await screen.findByText("fixture summary");
    expect(posts).toEqual([["/v1/account/rotation", { signerCredentialId: id(2), oldCredentialId: id(1), replacementCredentialId: id(3) }]]);
    await userEvent.click(button(/^Sign with passkey/)!);
    await vi.waitFor(() => expect(signed.sign).toHaveBeenCalled());
    expect(signed.sign.mock.calls[0]![0].invocation.args).toEqual([{ name: "context_rule_id", type: "u32", value: "0" }]);
  });

  it("offers step 2 again after a removal that failed", async () => {
    server({ passkeys: [passkey(1, 0), passkey(2, 1), passkey(3, 2)], change: change("REMOVE_PASSKEY", 1, 2, "FAILED") });
    await open();
    expect(screen.getByRole("alert").textContent).toContain("did not go through");
    expect(document.body.textContent).toContain(`Replacing passkey ${id(1).slice(0, 8)} with passkey ${id(3).slice(0, 8)}`);
    expect(button("Sign step 2")!.disabled).toBe(false);
  });

  it("says an unknown result is not known yet and offers nothing that would send again", async () => {
    server({ passkeys: [passkey(1, 0), passkey(2, null)], change: change("ADD_PASSKEY", 2, 1, "UNKNOWN") });
    await open();
    expect(screen.getByText(/It is not known yet whether/)).toBeTruthy();
    expect(button("Add a second passkey")!.disabled).toBe(true);
    expect(button("Finish adding it")!.disabled).toBe(true);
  });

  it("says the server is busy, not that another change was sent", async () => {
    server({ passkeys: [passkey(1, 0), passkey(2, null)] }, {
      "/v1/account/recovery": () => json(operation("ADD_PASSKEY", 1, 0)),
      [SIGNATURE_URL]: () => json({ error: { code: "RATE_LIMITED", requestId: "r1", field: "PASSKEY_SERVER_BUSY" } }, 429),
    });
    await open();
    await userEvent.click(button("Finish adding it")!);
    await userEvent.click(await screen.findByRole("button", { name: /^Sign with passkey/ }));
    await screen.findByText("The server is busy with other passkey changes. Nothing was sent. Try again in a moment.");
    expect(screen.queryByText(/Another passkey change was sent first/)).toBeNull();
    expect(screen.queryByText(/It is not known yet whether/)).toBeNull();
  });

  it("says when an unknown change cannot be settled at all", async () => {
    server({ passkeys: [passkey(1, 0), passkey(2, null)], change: { ...change("ADD_PASSKEY", 2, 1, "UNKNOWN")!, cannotSettle: true } });
    await open();
    expect(document.body.textContent).toContain("cannot be settled from your account either: passkey changes stay blocked.");
    expect(button("Finish adding it")!.disabled).toBe(true);
  });

  it("says the address is not known until it has been read", async () => {
    server({}, {});
    const reply = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) => (url === "/v1/account/passkeys" ? new Promise<Response>(() => {}) : reply(url, init)));
    location.hash = "#/account";
    render(<App />);
    await screen.findByText("Reading your passkeys.");
    expect(screen.getByText("Not known")).toBeTruthy();
    expect(screen.queryByText(/No account on Stellar testnet yet/)).toBeNull();
  });

  it("links to the services and signs out from the page", async () => {
    const { posts } = server({ passkeys: [passkey(1, 0)] }, { "/v1/auth/logout": () => json({ ok: true }) });
    await open();
    expect(screen.getByRole("link", { name: "Services on this server" }).getAttribute("href")).toBe("#/services");
    const section = screen.getByRole("region", { name: "This session" });
    await userEvent.click(within(section).getByRole("button", { name: "Sign out" }));
    await vi.waitFor(() => expect(screen.queryByRole("region", { name: "This session" })).toBeNull());
    expect(posts.map(([url]) => url)).toEqual(["/v1/auth/logout"]);
  });

  it("treats a lost answer to a signature as not known yet", async () => {
    server({ passkeys: [passkey(1, 0), passkey(2, null)] }, {
      "/v1/account/recovery": () => json(operation("ADD_PASSKEY", 1, 0)),
      [SIGNATURE_URL]: () => { throw new TypeError("connection lost"); },
    });
    await open();
    await userEvent.click(button("Finish adding it")!);
    await userEvent.click(await screen.findByRole("button", { name: /^Sign with passkey/ }));
    await screen.findByText(/It is not known yet whether/);
    await vi.waitFor(() => expect(button("Finish adding it")!.disabled).toBe(true));
    expect(button(/^Sign with passkey/)).toBeNull();
  });

  it("says nothing was sent when another change came first", async () => {
    server({ passkeys: [passkey(1, 0), passkey(2, null)] }, {
      "/v1/account/recovery": () => json({ error: { code: "REQUEST_INVALID", requestId: "r1", field: "PASSKEY_CHANGE_UNRESOLVED" } }, 400),
    });
    await open();
    await userEvent.click(button("Finish adding it")!);
    await screen.findByText(/Another passkey change was sent first/);
    expect(signed.sign).not.toHaveBeenCalled();
  });

  it("shows a removed passkey as removed and reads nothing as working before there is an account", async () => {
    server({ passkeys: [passkey(1, null, { removed: true }), passkey(2, 1)] });
    await open();
    expect(screen.getByRole("article", { name: "Removed passkey" }).textContent).toContain("can no longer sign");
    cleanup();
    server({ smartAccount: null, passkeys: [passkey(1, null)] }, { "/v1/account": () => refusal("READ_UNAVAILABLE", 503) });
    render(<App />);
    await screen.findByText(/Create your account first/);
    expect(button("Add a second passkey")).toBeNull();
  });
});
