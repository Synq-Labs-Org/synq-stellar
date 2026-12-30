// @vitest-environment jsdom
/** Two members whose names read the same are never named alike: a card must say which one it means. */
import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { apartFromReader, tellApart } from "../src/lib/names.ts";
import { GroupView, type Tab } from "../src/views/Group.tsx";
import { HOLDER, MEMBER } from "./asset-groups-fixtures.ts";
import { GROUP, json } from "./helpers.ts";
import { ME, BO, HASH, SOURCES, group, on, user, useScreens, version } from "./asset-groups-screens-kit.tsx";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});
useScreens();

const person = (userId: string, displayName: string, username: string | null = null, smartAccount: string | null = null) => ({ userId, displayName, username, smartAccount });
const named = (...names: string[]) => tellApart(names.map((n, i) => person(`id-${i}`, n, `user${i}`)), "nobody").map((m) => m.displayName);

describe("names that read the same", () => {
  it.each([
    ["the same word", "Sam", "Sam"], ["another case", "Sam", "SAM"], ["an invisible character", "Sam", "Sa\u200Bm"], ["a letter of another alphabet", "Sam", "S\u0430m"],
    ["full width", "Sam", "\uFF33am"], ["a capital i for an l", "Alan", "AIan"], ["spaces and a full stop", "Sam", " Sam. "],
  ])("are told apart: %s", (_, a, b) => {
    expect(named(a, b)).toEqual([`${a} (@user0)`, `${b.trim()} (@user1)`]);
  });

  it("are left alone where they differ", () => {
    expect(named("Sam", "Pam", "Sami")).toEqual(["Sam", "Pam", "Sami"]);
  });

  it("carry the short address where there is no username", () => {
    const told = tellApart([person("a", "Sam", null, MEMBER), person("b", "Sam", null, HOLDER)], "a").map((m) => m.displayName);
    expect(told).toEqual([`Sam (${MEMBER.slice(0, 6)}…${MEMBER.slice(-6)})`, `Sam (${HOLDER.slice(0, 6)}…${HOLDER.slice(-6)})`]);
  });

  it.each(["vault", "mandate"] as Tab[])("says which one on the %s tab, in the faces and in every rule", async (tab) => {
    on("GET", /\/asset-vault$/, () => json(group()));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), () => json({ group: { id: GROUP, chainGroupId: HASH, name: "Flat", createdBy: ME }, members: [
      { ...person(ME, "Sam", "sam_one", MEMBER), role: "CREATOR" }, { ...person(BO, "Sam", "sam_two", HOLDER), role: "MEMBER" }] }));
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: null, proposal: version(1, { members: [{ address: MEMBER, userId: ME, approved: false }, { address: HOLDER, userId: BO, approved: false }] }) }));
    on("GET", /\/balances$/, () => json({ groupId: GROUP, ledger: 1, mode: "MIXED", baseAsset: "USDC", totalShares: "0", lockedShares: "0", assets: [], positions: [],
      me: { sharesAtoms: "0", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } }, value: { status: "UNAVAILABLE", asset: "USDC", reason: "x", prices: [] } }));
    render(<GroupView groupId={GROUP} tab={tab} me={ME} onAccessLost={() => {}} open={() => () => {}} />);
    await waitFor(() => expect(document.body.textContent).toContain("Sam (@sam_two)"));
    if (tab === "vault") return;
    await user().click(await screen.findByRole("button", { name: "Read every rule" }));
    await waitFor(() => expect(screen.getByRole("dialog").textContent).toContain("Sam (@sam_one), Sam (@sam_two)"));
  });
});

describe("somebody else who reads as You", () => {
  it.each(["You", " you ", "You\u200B", "Y\u043Eu", "\uFF39ou", "You.", "You\u2060", "\u03A5ou"])("is told apart from the reader: %j", (name) => {
    expect(tellApart([person("a", "Ada"), person("b", name, "mallory")], "a")[1]!.displayName).toBe(`${name.trim()} (@mallory)`);
  });

  it("tells Al apart from Cyrillic, Greek, fullwidth I, fullwidth 1, and small caps", () => {
    for (const other of ["A\u0406", "A\u0399", "A\uFF29", "A\uFF11", "A\u029F", "A\u026A", "A\u04C0"]) {
      const told = tellApart([person("1", "Al", "al_real"), person("2", other, "mallory")], "nobody").map((p) => p.displayName);
      expect(told, `for ${JSON.stringify(other)}`).toEqual(["Al (@al_real)", `${other} (@mallory)`]);
    }
  });

  it("always carries @username or short address for direction controls, invisible chars, mixed scripts, or exotic Latin", () => {
    for (const name of ["\u202EuoY", "Ada\u200B", "A\u0430", "\u04AEou", "\u028F\u1D0F\u1D1C", "\uFF33am"]) {
      expect(apartFromReader(name, "mallory"), `apartFromReader for ${JSON.stringify(name)}`).toBe(`${name.trim()} (@mallory)`);
      expect(tellApart([person("1", name, "mallory", MEMBER)], "nobody")[0]!.displayName, `tellApart for ${JSON.stringify(name)}`).toBe(`${name.trim()} (@mallory)`);
    }
    expect(tellApart([person("1", "\u202EuoY", null, MEMBER)], "nobody")[0]!.displayName).toBe(`\u202EuoY (${MEMBER.slice(0, 6)}…${MEMBER.slice(-6)})`);
  });

  it("leaves ordinary single-script names alone, including Tamil, Arabic, Chinese, José and Łukasz", () => {
    const ordinary = ["தமிழ்", "أحمد", "王明", "José", "Łukasz", "Ada"];
    const told = tellApart(ordinary.map((n, i) => person(`o-${i}`, n, `user${i}`)), "nobody").map((p) => p.displayName);
    expect(told).toEqual(ordinary);
  });

  it("leaves a name that only holds the word", () => {
    expect(tellApart([person("b", "Young", "y")], "a")[0]!.displayName).toBe("Young");
  });
});
