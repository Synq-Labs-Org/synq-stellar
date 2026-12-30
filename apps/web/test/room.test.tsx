// @vitest-environment jsdom
/** A group's page: one header over every section, and the chat whose orb comes out into the orbit. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { GroupView, type Tab } from "../src/views/Group.tsx";
import { chatEventFor } from "./app-fixtures.ts";
import { GROUP, HASH, json, refusal } from "./helpers.ts";

const ME = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const vault = { groupId: GROUP, quality: "OK", evidence: "LOCAL_UNIT", pending: [], confirmed: {
  ledger: 1, observedAt: "2026-12-23T10:00:00.000Z", navAtoms: "12486500000", liquidAtoms: "12486500000", reservedExitAtoms: "0",
  totalShares: "10000000000", myShares: "3333333333", myLockedShares: "0" } };
const shares = { groupId: GROUP, evidence: "LOCAL_UNIT", totalShares: "10000000000", members: [{ userId: ME, shares: "3333333333" }] };
const detail = { group: { id: GROUP, chainGroupId: HASH, name: "Lisbon", createdBy: ME },
  members: [{ userId: ME, displayName: "Ada", role: "CREATOR", smartAccount: null }] };

beforeEach(() => {
  location.hash = `#/g/${GROUP}/chat`;
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path.endsWith(`/groups/${GROUP}`)) return json(detail);
    if (path.endsWith("/vault/shares")) return json(shares);
    if (path.endsWith("/vault")) return json(vault);
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const props = { groupId: GROUP, me: ME, onAccessLost: () => {}, open: () => () => {} };
const page = (tab: Tab) => render(<GroupView {...props} tab={tab} />);
const orb = (): HTMLElement => document.querySelector<HTMLElement>(".orb-button")!;
const inert = (selector: string): boolean => document.querySelector(selector)!.hasAttribute("inert");

describe("a group's page", () => {
  it("shows no number while the money is being read, and then the balance", async () => {
    page("chat");
    expect(orb().textContent).not.toMatch(/\d/);
    await waitFor(() => expect(orb().getAttribute("aria-label")).toContain("1248.65 USDC in the vault"));
  });

  it("opens the orbit from the orb, keeps the hidden part out of reach and goes back on Escape", async () => {
    const view = page("chat");
    await screen.findByText("USDC in the vault", { selector: ".orb-unit" });
    expect(orb().getAttribute("aria-expanded")).toBe("false");
    expect(inert(".orbit")).toBe(true);
    fireEvent.click(orb());
    expect(location.hash).toBe(`#/g/${GROUP}/map`);
    const room = document.querySelector(".room");
    view.rerender(<GroupView {...props} tab="map" />);
    // The same page, so that going from one to the other is the animation.
    expect(document.querySelector(".room")).toBe(room);
    expect(orb().getAttribute("aria-expanded")).toBe("true");
    expect(inert(".orbit")).toBe(false);
    expect(inert(".room-side")).toBe(true);
    expect(inert(".messages")).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(location.hash).toBe(`#/g/${GROUP}/chat`));
  });

  it("cuts a member's amount to two places and keeps every digit in the title and the name", async () => {
    page("chat");
    const amount = await screen.findByTitle("416.2166666");
    expect(amount.textContent).toBe("416.21");
    expect(screen.getByRole("link", { name: "You: about 416.2166666 USDC" })).toBeTruthy();
  });

  it("keeps one header, with one first heading and the stream said once, over every section", async () => {
    const view = page("chat");
    await screen.findByRole("heading", { level: 1, name: "Lisbon" });
    const head = document.querySelector(".group-head");
    for (const tab of ["vault", "moves", "strategies", "activity", "members", "map", "chat"] as const) {
      view.rerender(<GroupView {...props} tab={tab} />);
      expect(document.querySelector(".group-head")).toBe(head);
      expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
      expect(document.querySelectorAll(".group-head .stream")).toHaveLength(1);
      expect(document.querySelectorAll(".page-head .stream")).toHaveLength(0);
    }
  });
});

describe("a warning from the watch in the chat", () => {
  it("is a plain line with its words, like other events", async () => {
    const card = { alert: "CANNOT_CHECK", phase: "OPEN", since: "2026-12-26T09:00:00.000Z", at: "2026-12-26T09:05:00.000Z" };
    render(<GroupView {...props} tab="chat" open={(_group, handlers) => {
      queueMicrotask(() => handlers.onEvent({ ...chatEventFor("1", card, "WATCH_ALERT"), groupId: GROUP, actor: "system" }));
      return () => {};
    }} />);
    const line = await screen.findByText(/Sync cannot check this group's money since 26 Dec 2026, 09:00 UTC\./);
    expect(line.closest("li")?.className).toContain("system");
  });
});
