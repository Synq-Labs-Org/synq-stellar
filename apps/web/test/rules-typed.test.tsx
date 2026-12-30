// @vitest-environment jsdom
/** LOCAL_UNIT. A half-filled rules form is kept for its person and group until it was sent, given up or signed out. */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { forgetTypedRules, TYPED_CLEARED } from "../src/lib/draft-typed.ts";
import { track } from "../src/lib/operations.ts";
import { GroupView } from "../src/views/Group.tsx";
import { MEMBER } from "./asset-groups-fixtures.ts";
import { active, click, group, HASH, ME, on, page, RULES, SOURCES, useScreens, version } from "./asset-groups-screens-kit.tsx";
import { GROUP, json } from "./helpers.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();

const cash = () => screen.findByRole<HTMLInputElement>("textbox", { name: /USDC kept as cash/ });
const type = async (value: string) => {
  await click(/Always keep in cash/);
  const input = await cash();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const open = async () => { page("rules"); await click("Change the rules"); };
/** What a reload does: the page is drawn anew with only the tab's storage left. */
const reload = () => { cleanup(); page("rules"); };
const kept = () => Object.keys(sessionStorage).filter((k) => k.startsWith("sync.rules-typed:"));
const form = () => document.querySelector(".rules-form");
const settled = () => screen.findByRole("heading", { name: "What we agreed" });
const typedThen = async (value = "25") => { await open(); await type(value); };
const sent = (executionId: string | null, finality: "PENDING" | "FAILED" = "PENDING") => track({
  operationId: "33333333-3333-4333-8333-333333333333", groupId: GROUP, kind: "PAUSE", subject: "Propose new rules", executionId,
  transaction: finality === "FAILED" ? { finality, state: "FAILED", txHash: null } as never : { finality, state: "SUBMITTED", txHash: null },
  at: new Date(Date.now() + 1000).toISOString(),
});

describe("a half-filled rules form", () => {
  it("opens again with what was typed after a reload", async () => {
    await typedThen();
    reload();
    await click(/Always keep in cash/);
    expect((await cash()).value).toBe("25");
    expect(kept()).toHaveLength(1);
  });

  it("is gone once given up", async () => {
    await typedThen();
    await click("Cancel");
    expect(kept()).toHaveLength(0);
    reload();
    await settled();
    expect(form()).toBeNull();
  });

  it("is gone on sign out", async () => {
    await typedThen();
    forgetTypedRules();
    reload();
    await settled();
    expect(form()).toBeNull();
  });

  it("is thrown away, and said so in one line, when the rules changed underneath", async () => {
    await typedThen();
    on("GET", /\/terms$/, () => json({ vault: null, active: { ...active, hash: HASH }, proposal: null }));
    reload();
    expect(await screen.findByText(TYPED_CLEARED)).toBeTruthy();
    expect(kept()).toHaveLength(0);
    expect(form()).toBeNull();
  });

  it("is not restored over rules that wait to be signed, and is kept for when they are gone", async () => {
    await typedThen();
    on("GET", /\/terms$/, () => json({ vault: null, active: { ...active, hash: RULES }, proposal: version(2, { state: "PENDING" }) }));
    reload();
    await settled();
    expect(form()).toBeNull();
    expect(kept()).toHaveLength(1);
  });

  it("is gone once the proposal was accepted by the server", async () => {
    await typedThen();
    cleanup();
    sent("77777777-7777-4777-8777-777777777777");
    page("rules");
    await settled();
    await waitFor(() => expect(kept()).toHaveLength(0));
    expect(form()).toBeNull();
  });

  it.each([
    ["no answer came", null, "PENDING"],
    ["the ledger refused it", "77777777-7777-4777-8777-777777777777", "FAILED"],
  ] as const)("is kept where %s", async (_name, executionId, finality) => {
    await typedThen();
    cleanup();
    sent(executionId, finality);
    page("rules");
    await click(/Always keep in cash/);
    expect((await cash()).value).toBe("25");
  });

  it("is still there after backing out of the approval", async () => {
    await typedThen();
    await click("1 change");
    await click("Close");
    await click("Change the rules");
    await click(/Always keep in cash/);
    expect((await cash()).value).toBe("25");
  });

  it("is nobody else's, and what cannot be read is ignored", async () => {
    await typedThen();
    const [key] = kept();
    const found = sessionStorage.getItem(key!)!;
    sessionStorage.clear();
    sessionStorage.setItem(`sync.rules-typed:CSOMEBODYELSE:${GROUP}`, found);
    sessionStorage.setItem(key!, "{\"rules\":1}");
    reload();
    await settled();
    expect(form()).toBeNull();
  });
});

/* The first rules are written in getting started, which holds its own form. */
describe("a half-filled form of the first rules", () => {
  const openGroup = () => {
    on("GET", /\/asset-vault$/, () => json(group({ founders: [MEMBER] })));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), () => json({ group: { id: GROUP, chainGroupId: HASH, name: "Flat", createdBy: ME }, members: [{ userId: ME, displayName: "Ada", smartAccount: MEMBER, role: "CREATOR" }] }));
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: null, proposal: null }));
    on("GET", /\/balances$/, () => json({
      groupId: GROUP, ledger: 1, mode: "MIXED", baseAsset: "USDC", totalShares: "0", lockedShares: "0", positions: [],
      assets: (["USDC", "XLM"] as const).map((asset) => ({ asset, heldAtoms: "0", cashAtoms: "0", reservedExitAtoms: "0", inPoolsAtoms: "0" })),
      me: { sharesAtoms: "0", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } }, value: { status: "UNAVAILABLE", asset: "USDC", reason: "no price", prices: [] },
    }));
    location.hash = `#/g/${GROUP}/mandate?start=editor`;
    render(<GroupView groupId={GROUP} tab="mandate" me={ME} onAccessLost={() => {}} open={() => () => {}} />);
  };

  it("holds what was typed after a reload", async () => {
    openGroup();
    await type("25");
    cleanup();
    openGroup();
    await click(/Always keep in cash/);
    await waitFor(async () => expect((await cash()).value).toBe("25"));
  });
});
