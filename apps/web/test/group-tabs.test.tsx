// @vitest-environment jsdom
/** LOCAL_UNIT. The five tabs, what stands on them before the group is open, the header's line and the one orb. */
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GroupView, type Tab } from "../src/views/Group.tsx";
import { HOLDER, MEMBER } from "./asset-groups-fixtures.ts";
import { GROUP, json } from "./helpers.ts";
import { ME, BO, HASH, active, group, on, useScreens, version } from "./asset-groups-screens-kit.tsx";

// The server's digest, which the fixtures use, opens the database migrations on import: a browser-like run cannot.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
// In a browser-like run bytes come from two realms, and the Stellar SDK accepts only one: use Node's for both.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();

const member = (userId: string, displayName: string, smartAccount: string) => ({ userId, displayName, smartAccount, role: userId === ME ? "CREATOR" : "MEMBER" });
beforeEach(() => {
  on("GET", /\/asset-vault$/, () => json(group()));
  on("GET", new RegExp(`/v1/groups/${GROUP}$`), () => json({ group: { id: GROUP, chainGroupId: HASH, name: "Lisbon", createdBy: ME }, members: [member(ME, "Ada", MEMBER), member(BO, "Bo", HOLDER)] }));
  // jsdom lays nothing out: a place in the page is measured through its parents.
  vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) { return this.parentElement; });
});

const view = (tab: Tab) => <GroupView groupId={GROUP} tab={tab} me={ME} onAccessLost={() => {}} open={() => () => {}} />;
const rules = (over: Record<string, unknown>, proposal: unknown = null) =>
  on("GET", /\/terms$/, () => json({ vault: { pricedDepositSwitch: false, priceSources: [], matchesRegistry: true }, active: over && { ...active, ...over }, proposal }));
const line = () => document.querySelector(".state-line")!.textContent;

describe("the five tabs", () => {
  it.each([
    ["vault", /^Your share$/], ["funding", /Add money/], ["mandate", /^Decisions, Lisbon$/], ["strategies", /^Strategies, Lisbon$/],
  ] as const)("opening %s directly shows its page", async (tab, heading) => {
    render(view(tab));
    expect((await screen.findAllByRole("heading", { name: heading })).length).toBeGreaterThan(0);
  });

  it("follows the address from tab to tab, with the header and one orb kept", async () => {
    const shown = render(view("vault"));
    await screen.findByRole("heading", { name: "Your share" });
    const orb = await waitFor(() => { const found = document.querySelector(".group-orb"); expect(found).toBeTruthy(); return found!; });
    const header = document.querySelector(".room-head")!;
    for (const tab of ["mandate", "strategies", "activity", "members", "vault"] as const) {
      shown.rerender(view(tab));
      await waitFor(() => expect(document.querySelectorAll(".orb-slot")).toHaveLength(1));
      expect(document.querySelector(".group-orb")).toBe(orb);
      expect(document.querySelectorAll(".group-orb")).toHaveLength(1);
      expect(document.querySelector(".room-head")).toBe(header);
    }
  });

  it("keeps a set-up group's activity and members where they were", async () => {
    const shown = render(view("activity"));
    expect(screen.getByRole("heading", { level: 2, name: "Activity" })).toBeTruthy();
    shown.rerender(view("members"));
    expect(await screen.findByRole("heading", { name: /2 members|Members/ })).toBeTruthy();
  });
});

describe("the line under the header", () => {
  it("is empty when nothing is next", async () => {
    render(view("vault"));
    await screen.findByRole("heading", { name: "Your share" });
    expect(line()).toBe("");
  });

  it("says paused on every tab", async () => {
    rules({ paused: true });
    const shown = render(view("vault"));
    for (const tab of ["vault", "mandate", "strategies", "activity", "members"] as const) {
      shown.rerender(view(tab));
      await waitFor(() => expect(line()).toBe("Paused. You can still take your money out."));
    }
  });

  it("asks for a yes, leads to the rules and marks Decisions", async () => {
    rules({}, version(2, { members: [{ address: MEMBER, userId: ME, approved: false }, { address: HOLDER, userId: BO, approved: false }] }));
    render(view("members"));
    const link = await screen.findByRole("link", { name: "Waiting for you and Bo" });
    expect(link.getAttribute("href")).toBe(`#/g/${GROUP}/mandate`);
    expect(screen.getByRole("link", { name: /^Decisions\s?, new rules need your yes$/ })).toBeTruthy();
  });
});

describe("before the group is open", () => {
  beforeEach(() => {
    on("GET", /\/terms$/, () => json({ vault: { pricedDepositSwitch: false, priceSources: [], matchesRegistry: true }, active: null, proposal: null }));
    on("GET", /\/balances$/, () => json({ groupId: GROUP, ledger: 1, mode: "MIXED", baseAsset: "USDC", totalShares: "0", lockedShares: "0", assets: [], positions: [],
      me: { sharesAtoms: "0", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } }, value: { status: "UNAVAILABLE", asset: "USDC", lowAtoms: null, highAtoms: null, prices: [] } }));
  });

  it("shows getting started on money, decisions and strategies, with no line", async () => {
    const shown = render(view("vault"));
    for (const [tab, title] of [["vault", "Set up, no rules yet"], ["mandate", "No rules yet"], ["strategies", "Resting"]] as const) {
      shown.rerender(view(tab));
      expect(await screen.findByRole("heading", { level: 2, name: title })).toBeTruthy();
      expect(line()).toBe("");
    }
  });
});
