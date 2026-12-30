// @vitest-environment jsdom
/**
 * LOCAL_UNIT. The approval as a side sheet: the same checks as the plain view, and each state it can end in. Refused and
 * cancelled passkeys, lost answers, offline, expiry and an earlier unfinished approval come first.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { setAssetPins } from "../src/lib/asset-groups-check.ts";
import { rememberGroupContracts } from "../src/lib/asset-groups-known.ts";
import { track } from "../src/lib/operations.ts";
import { NODE_URL } from "../src/lib/chain-read.ts";
import { ApprovalSheet } from "../src/views/asset-groups/ApprovalSheet.tsx";
import { useSignedPools } from "../src/views/asset-groups/PoolCheck.tsx";
import { REVIEWED_POOL_CODE } from "../src/views/group/start/pools.ts";
import { address, assetNodeEntries, bytes, HOLDER, instanceEntryXdr, MANDATE, MEMBER, OTHER_CONTRACT, PINS, POOL, treeOf, u32, VAULT } from "./asset-groups-fixtures.ts";
import { firstParams, map, vec } from "./asset-groups-terms-fixtures.ts";
import { GROUP, json, refusal } from "./helpers.ts";
import {
  at, click, enabled, group, ledger, limits, on, operation, passkey, posted, proposalOperation, sent, transaction, user, useScreens, version,
} from "./asset-groups-screens-kit.tsx";
import { setReviewedPools } from "../src/lib/asset-groups-terms.ts";
import { TOKENS } from "../src/lib/pins.ts";

// The server's digest, which the fixtures use, opens the database migrations on import: a browser-like run cannot.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
// In a browser-like run bytes come from two realms, and the Stellar SDK accepts only one: use Node's for both.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();
// The pool these tests lend to stands on the list in place of the real one.
beforeEach(() => setReviewedPools([{ pool: POOL, codeHash: REVIEWED_POOL_CODE, coins: [TOKENS.USDC, TOKENS.XLM] }]));
afterEach(() => setReviewedPools(null));

const closed = vi.fn();
/** Pausing: the smallest action there is, signed by one member. */
function open(over: Partial<Parameters<typeof operation>[3]> = {}) {
  closed.mockReset();
  rememberGroupContracts(GROUP, { vault: VAULT, mandate: MANDATE, authority: group().contracts[2]!.address });
  on("POST", /\/pause$/, () => json(operation("PAUSE", treeOf("pause"), {}, over)));
  return render(
    <ApprovalSheet title="Pause the group" heading="Pause the group?" intent={{ kind: "PAUSE" }} where={{ groupId: GROUP, group: group(), member: MEMBER }}
      facts={[["What happens", "Nothing new is added or risked."]]} onClose={closed}
      prepare={async () => (await fetch(`/v1/groups/${GROUP}/asset-vault/pause`, { method: "POST" })).json()} />,
  );
}
const dialog = () => screen.getByRole("dialog", { name: "Pause the group" });
const approve = async () => { await enabled(); await click("Approve with passkey"); };
const stateOf = () => document.querySelector("[data-state]")?.getAttribute("data-state");

describe("before anything is sent", () => {
  it("signs and sends nothing when the passkey is refused, and can be asked again", async () => {
    passkey.mockRejectedValueOnce(new DOMException("cancelled", "NotAllowedError"));
    open();
    await approve();
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
    await enabled();
    expect(posted(/signature$/)).toEqual([]);
    expect(stateOf()).toBeUndefined();
  });

  it("is blocked, with the exact details open, when the request is not what was asked for", async () => {
    open({ kind: "REDEEM_IN_KIND" });
    await screen.findByText("Signing is blocked.");
    expect(document.querySelector("details.exact")!.hasAttribute("open")).toBe(true);
    expect((await screen.findByRole("button", { name: "Approve with passkey" })).hasAttribute("disabled")).toBe(true);
    expect(document.querySelector("details.exact")!.textContent).toContain("cannot be had back. Use Add money.");
    expect(passkey).not.toHaveBeenCalled();
  });

  it("offers only a new request once this one has expired", async () => {
    open({ expiresAt: at(-1) });
    await screen.findByText("Signing is blocked.");
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    expect(screen.getByRole("button", { name: "Prepare a new request" })).toBeTruthy();
  });

  it("approves nothing while offline", async () => {
    open();
    await enabled();
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    act(() => { dispatchEvent(new Event("offline")); });
    expect(await screen.findByText(/You are offline/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve with passkey" }).hasAttribute("disabled")).toBe(true);
    online.mockRestore();
    act(() => { dispatchEvent(new Event("online")); });
  });

  it("waits for a tick while an earlier one has no result", async () => {
    track({ operationId: "88888888-8888-4888-8888-888888888888", groupId: GROUP, kind: "PAUSE" as never, subject: "Pause the group", executionId: null, transaction: null, at: at(-60) });
    open();
    await screen.findByText(/could do it twice/);
    expect((await screen.findByRole("button", { name: "Approve with passkey" })).hasAttribute("disabled")).toBe(true);
    await user().click(screen.getByRole("checkbox", { name: /I checked/ }));
    await enabled();
  });

  it("signs nothing in a build whose contracts are not reviewed", async () => {
    setAssetPins(null);
    open();
    await screen.findByText(/These actions are not on yet/);
    expect((await screen.findByRole("button", { name: "Approve with passkey" })).hasAttribute("disabled")).toBe(true);
    setAssetPins(PINS);
  });

  it("closes with Escape before anything is signed", async () => {
    open();
    await enabled();
    await user().keyboard("{Escape}");
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

describe("after the passkey", () => {
  it("stays open through Escape while the answer is awaited, and says Sending until the server answered", async () => {
    on("POST", /\/signature$/, () => new Promise<Response>(() => {}));
    open();
    await approve();
    await screen.findByRole("heading", { name: "Sending…" });
    expect(screen.queryByRole("heading", { name: "Confirming" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close" }).hasAttribute("disabled")).toBe(false);
    await user().keyboard("{Escape}");
    expect(closed).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /passkey|new request/ })).toBeNull();
  });

  it("says it does not know after a lost answer, and only asks again about the same request with the same key", async () => {
    const keys: (string | null)[] = [];
    const real = globalThis.fetch;
    on("POST", /\/signature$/, () => Promise.reject(new TypeError("offline")));
    vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
      if (/\/signature$/.test(url)) keys.push(new Headers(init.headers).get("idempotency-key"));
      return real(url, init);
    });
    open();
    await approve();
    await screen.findByRole("heading", { name: "We don't know yet" });
    expect(dialog().textContent).toContain("The server did not say whether this was sent. Do not sign again.");
    expect(screen.queryByRole("heading", { name: /Failed|Confirmed/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    expect(dialog().textContent).toContain("Exact signed details");
    on("POST", /\/signature$/, () => json({ ...sent, transaction: transaction() }));
    await click("Ask for the result of this same request");
    await screen.findByRole("heading", { name: "Confirming" });
    expect(posted(/signature$/)).toHaveLength(2);
    expect(posted(/signature$/)[1]!.body).toEqual(posted(/signature$/)[0]!.body);
    expect(keys[1]).toBe(keys[0]);
    expect(passkey).toHaveBeenCalledTimes(1);
  });

  it("goes back to the request when the server refused it", async () => {
    on("POST", /\/signature$/, () => refusal("REQUEST_INVALID", 400));
    open();
    await approve();
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
    await enabled();
    expect(stateOf()).toBeUndefined();
  });

  it.each([
    ["Failed", { finality: "FAILED", state: "FAILED", txHash: null }, "Failed on the network. Nothing moved."],
    ["We don't know yet", { finality: "UNKNOWN", state: "UNKNOWN", txHash: null }, "do not send it again"],
  ])("reads %s as the ledger has it", async (title, result, words) => {
    on("POST", /\/signature$/, () => json({ ...sent, transaction: result }));
    on("GET", /\/executions\//, () => json({ ...sent, kind: "X", transaction: result, denialCode: null, effect: null, updatedAt: at(0) }));
    open();
    await approve();
    await screen.findByRole("heading", { name: title });
    expect(dialog().textContent).toContain(words);
    expect(screen.queryByRole("heading", { name: "Confirmed" })).toBeNull();
  });

  it("says Confirmed only when the ledger does, and Done closes it", async () => {
    open();
    await approve();
    await screen.findByRole("heading", { name: "Confirming" });
    expect(screen.queryByRole("heading", { name: "Confirmed" })).toBeNull();
    ledger.finality = "CONFIRMED";
    await screen.findByRole("heading", { name: "Confirmed" }, { timeout: 8000 });
    await click("Done");
    expect(closed).toHaveBeenCalledTimes(1);
  }, 20_000);
});

describe("before() guard and pool code hash check", () => {
  it("runs before() only once on two fast clicks, and frees the button with a message when before() rejects", async () => {
    let calls = 0;
    let rejectBefore!: (e: Error) => void;
    const before = () => {
      calls++;
      return new Promise<string | null>((_, rej) => { rejectBefore = rej; });
    };
    const op = operation("PAUSE", treeOf("pause"));
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      render(<ApprovalSheet title="Pause" intent={{ kind: "PAUSE" }} where={{ groupId: group().groupId, group: group(), member: MEMBER }}
        facts={[]} prepare={() => Promise.resolve(op as never)} before={before} onClose={() => {}} />);
      const btn = await screen.findByRole("button", { name: "Approve with passkey" });
      await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
      await act(async () => {
        btn.click();
        btn.click();
      });
      expect(calls).toBe(1);
      await act(async () => { rejectBefore(new Error("boom")); await Promise.resolve(); });
      expect((btn as HTMLButtonElement).disabled).toBe(false);
      expect(screen.getByText(/could not be checked/i)).toBeTruthy();
      expect(screen.getByText(/nothing was signed/i)).toBeTruthy();
      expect(passkey).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("holds signing and never claims reviewed code when the signed Params carry a different pool wasmHash", async () => {
    const badHash = "77".repeat(32);
    const terms = version(1, {
      pools: [{ pool: POOL, asset: "USDC", wasmHash: badHash, maxExposureBps: 3000 }],
    }, { fields: { pools: vec([map({ pool: address(POOL), wasm_hash: bytes(badHash), asset: u32(0), max_exposure_bps: u32(3000) })]) } });
    const approveTree = { ...treeOf("approve"), args: [address(MEMBER), bytes(terms.hash)] };
    on("POST", new RegExp(`^${NODE_URL.replaceAll(".", "\\.")}`), () => {
      const node = assetNodeEntries();
      node.result.entries.push({ xdr: instanceEntryXdr(POOL, REVIEWED_POOL_CODE, []) });
      return json(node);
    });
    render(<ApprovalSheet title="Sign" intent={{ kind: "APPROVE", hash: terms.hash, told: terms as never, encoded: terms.paramsXdr }}
      where={{ groupId: group().groupId, group: group(), member: MEMBER }} facts={[]}
      prepare={() => Promise.resolve(operation("MANDATE_APPROVAL", approveTree, { rulesHash: terms.hash }, { terms }) as never)} onClose={() => {}} />);
    await screen.findByText("Signing is blocked.");
    expect(document.body.textContent).toContain("A lending pool in these rules does not run the code Sync reviewed.");
    expect(screen.queryByText(/It runs the code Sync reviewed/)).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect((screen.getByRole("button", { name: "Approve with passkey" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("runs the pool code check for PROPOSE as well and blocks an unreviewed code hash", async () => {
    const badHash = "77".repeat(32);
    const params = firstParams({
      fields: { pools: vec([map({ pool: address(POOL), wasm_hash: bytes(badHash), asset: u32(0), max_exposure_bps: u32(3000) })]) },
    });
    on("POST", new RegExp(`^${NODE_URL.replaceAll(".", "\\.")}`), () => {
      const node = assetNodeEntries();
      node.result.entries.push({ xdr: instanceEntryXdr(POOL, REVIEWED_POOL_CODE, []) });
      return json(node);
    });
    render(<ApprovalSheet title="Propose"
      intent={{ kind: "PROPOSE", terms: { mode: "MIXED", after: 0, members: [MEMBER, HOLDER], limits: { USDC: limits, XLM: limits }, pools: [{ pool: POOL, asset: "USDC", maxExposureBps: 3000 }], payee: null, periodSeconds: 86_400, approvalDays: 14, expiresDays: 365, price: null } }}
      where={{ groupId: group().groupId, group: group(), member: MEMBER }} facts={[]}
      prepare={() => Promise.resolve(proposalOperation(params))} onClose={() => {}} />);
    await screen.findByText("Signing is blocked.");
    expect(document.body.textContent).toContain("A lending pool in these rules does not run the code Sync reviewed.");
    expect(screen.queryByText(/It runs the code Sync reviewed/)).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect((screen.getByRole("button", { name: "Approve with passkey" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("resets pool reading and acknowledgement when the pool addresses change", async () => {
    const POOL_B = OTHER_CONTRACT;
    let reads = 0;
    on("POST", new RegExp(`^${NODE_URL.replaceAll(".", "\\.")}`), () => {
      reads++;
      return Promise.reject(new TypeError("down"));
    });
    function Harness({ pools }: { pools: { pool: string; wasmHash: string }[] }) {
      const check = useSignedPools(pools);
      return <><div data-testid="held">{String(check.held)}</div>{check.view}</>;
    }
    const view = render(<Harness pools={[{ pool: POOL, wasmHash: REVIEWED_POOL_CODE }]} />);
    const box = await screen.findByRole("checkbox");
    await user().click(box);
    expect(screen.getByTestId("held").textContent).toBe("false");
    view.rerender(<Harness pools={[{ pool: POOL_B, wasmHash: REVIEWED_POOL_CODE }]} />);
    expect(await screen.findByTestId("held")).toHaveProperty("textContent", "true");
    await waitFor(() => expect(reads).toBeGreaterThanOrEqual(2));
    expect((await screen.findByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  });
});
