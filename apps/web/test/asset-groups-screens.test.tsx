// @vitest-environment jsdom
/** LOCAL_UNIT. Which kind of group it is, and what stands there before that is known. */
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rememberAssetGroup } from "../src/lib/asset-groups-known.ts";
import { GroupView } from "../src/views/Group.tsx";
import { GROUP, json, refusal } from "./helpers.ts";
import { ME, HASH, group, asked, on, useScreens } from "./asset-groups-screens-kit.tsx";

// The server's digest, which the fixtures use, opens the database migrations on import: a browser-like run cannot.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
// In a browser-like run bytes come from two realms, and the Stellar SDK accepts only one: use Node's for both.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();

describe("old and new groups", () => {
  const view = () => render(<GroupView groupId={GROUP} tab="vault" me={ME} onAccessLost={() => {}} open={() => () => {}} />);
  beforeEach(() => on("GET", new RegExp(`/v1/groups/${GROUP}$`), () => json({ group: { id: GROUP, chainGroupId: HASH, name: "Lisbon", createdBy: ME }, members: [] })));

  it("an old group keeps its own pages", async () => {
    on("GET", /\/asset-vault$/, () => json(group({ status: "NOT_STARTED", mode: null, baseAsset: null, contracts: [], assets: [] })));
    view();
    await waitFor(() => expect(asked.some((a) => a.path.endsWith("/asset-vault"))).toBe(true));
    expect(screen.getByRole("heading", { level: 2, name: "Money" })).toBeTruthy();
    expect(screen.queryByText(/A group that holds/)).toBeNull();
  });
  it("a group that holds both coins gets its own money page", async () => {
    on("GET", /\/asset-vault$/, () => json(group()));
    view();
    expect(await screen.findByRole("button", { name: "Take out" })).toBeTruthy();
    expect(screen.getByText("XLM in the group")).toBeTruthy();
  });
  it("a group seen to be one of these is not shown as an old one when the read fails", async () => {
    rememberAssetGroup(GROUP);
    on("GET", /\/asset-vault$/, () => refusal("INTERNAL", 500));
    view();
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Money" })).toBeNull();
  });
});

describe("before the kind of group is known", () => {
  it.each([["vault", "Money"], ["funding", "Deposit"], ["mandate", "Decisions"]] as const)("the %s page of a first visit shows neither kind", async (tab, title) => {
    let answer: (r: Response) => void = () => {};
    on("GET", /\/asset-vault$/, () => new Promise<Response>((done) => { answer = done; }));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), () => json({ group: { id: GROUP, chainGroupId: HASH, name: "Lisbon", createdBy: ME }, members: [] }));
    render(<GroupView groupId={GROUP} tab={tab} me={ME} onAccessLost={() => {}} open={() => () => {}} />);
    expect(screen.getByRole("heading", { level: 2, name: title })).toBeTruthy();
    expect(screen.getByText("Reading the group…")).toBeTruthy();
    // Nothing of the old group's pages is read or drawn meanwhile.
    expect(asked.filter((a) => !/\/(asset-vault|groups\/[^/]+)$/.test(a.path))).toEqual([]);
    answer(json(group()));
    if (tab === "mandate") expect(await screen.findByRole("heading", { name: "What we agreed" })).toBeTruthy();
    else expect(await screen.findByRole("button", { name: "Take out" })).toBeTruthy();
    expect(screen.queryByText("Reading the group…")).toBeNull();
  });
});
