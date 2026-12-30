// @vitest-environment jsdom
/** The frame of the app: the list of chats, what is at its foot, the header of a group's page and the phone's version, on FIXTURE answers. */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, parseRoute } from "../src/App.tsx";
import { rememberAssetGroup } from "../src/lib/asset-groups-known.ts";
import { orbLook } from "../src/ui/Orb.tsx";
import { When } from "../src/ui/Sidebar.tsx";
import { GroupHeader, SlimHeader, useMoneyLinks } from "../src/ui/Shell.tsx";
import { json, refusal } from "./helpers.ts";

const id = (n: number): string => `${String(n).repeat(8)}-1111-4111-8111-${String(n).repeat(12)}`;
const ME = id(1), TRIP = id(2), FLAT = id(3);
const group = (groupId: string, name: string, lastMessage: unknown = null) => ({ id: groupId, chainGroupId: "ab".repeat(32), name, createdBy: ME, lastMessage });
const person = (n: number, displayName: string) => ({ userId: id(n), username: displayName.toLowerCase(), displayName, photo: null, relation: "CONTACT", requestId: null, chatId: id(n) });
const chat = (n: number, name: string, unread: number, lastAt: string | null, text?: string) => ({
  chatId: id(n), person: person(n, name), open: true, unread, lastSeq: "1", lastAt,
  lastMessage: text ? { text, senderName: name, at: lastAt } : null,
});
const people = {
  contacts: [], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [],
  chats: [chat(5, "Ravi", 0, "2020-01-01T10:00:00.000Z", "You paid 5"), chat(6, "Mei", 2, "2020-03-01T10:00:00.000Z", "Add Noor?")],
  unread: { messages: 2, requests: 3 }, cursor: "1",
};

function server(extra: Record<string, () => Response> = {}) {
  const calls: { path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const path = `${init.method} ${url.split("?")[0]}`;
    calls.push({ path, body: init.body ? JSON.parse(init.body as string) : null });
    const answer = extra[path];
    if (answer) return answer();
    if (path === "GET /v1/auth/session") return json({ user: { id: ME, displayName: "Ada", username: "ada" }, expiresAt: "2099-01-01T00:00:00.000Z" });
    if (path === "GET /v1/groups") return json({ groups: [group(TRIP, "Trip fund", { text: "<b>Booked</b>", senderName: "Ravi", at: "2020-03-02T09:30:00.000Z" }), group(FLAT, "Flat bills")] });
    if (path === "GET /v1/people") return json(people);
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  return calls;
}
const rows = (name: "Groups" | "People") => [...screen.getByRole("navigation", { name }).querySelectorAll(".chat-row")];
const open = async (hash = "") => {
  location.hash = hash;
  render(<App />);
  await screen.findByText("Trip fund", { selector: ".chat-name" });
};
afterEach(() => { cleanup(); vi.unstubAllGlobals(); location.hash = ""; sessionStorage.clear(); localStorage.clear(); });

describe("the list of chats", () => {
  it("shows each group with its orb, and a second line and time only where the server sends them", async () => {
    server();
    await open();
    const [trip, flat] = rows("Groups") as [Element, Element];
    expect(trip.getAttribute("href")).toBe(`#/g/${TRIP}/chat`);
    expect(trip.querySelector("img.orb")!.getAttribute("alt")).toBe("");
    // Text from a stranger stays text.
    expect(trip.querySelector(".chat-line")!.textContent).toBe("Ravi: <b>Booked</b>");
    expect(trip.querySelector("b")).toBeNull();
    expect(trip.querySelector("time")!.getAttribute("datetime")).toBe("2020-03-02T09:30:00.000Z");
    expect(flat.querySelector(".chat-line")).toBeNull();
    expect(flat.querySelector("time")).toBeNull();
  });

  it("puts the group with the newest message first, and those without one after in their order", async () => {
    const said = (day: string) => ({ text: "hi", senderName: "Ravi", at: `2020-03-${day}T09:00:00.000Z` });
    server({ "GET /v1/groups": () => json({ groups: [group(id(4), "Quiet one"), group(FLAT, "Flat bills", said("01")), group(id(7), "Quiet two"), group(TRIP, "Trip fund", said("05"))] }) });
    await open();
    expect(rows("Groups").map((r) => r.querySelector(".chat-name")!.textContent)).toEqual(["Trip fund", "Flat bills", "Quiet one", "Quiet two"]);
  });

  it("writes the clock time today, the weekday within a week, else the date", () => {
    const now = new Date(2020, 2, 20, 15, 0);
    const shown = (at: Date) => { const { container, unmount } = render(<When at={at.toISOString()} now={now} />); const text = container.textContent; unmount(); return text; };
    expect(shown(new Date(2020, 2, 20, 9, 5))).toBe("09:05");
    expect(shown(new Date(2020, 2, 17, 9, 5))).toBe("Tue");
    expect(shown(new Date(2020, 2, 13, 9, 5))).toBe("13 Mar");
    expect(shown(new Date(2019, 2, 13, 9, 5))).toBe("13 Mar 2019");
  });

  it("shows people latest first, with what is unread, and requests with their count", async () => {
    server();
    await open();
    await waitFor(() => expect(rows("People")).toHaveLength(2));
    expect(rows("People").map((r) => r.querySelector(".chat-name")!.textContent)).toEqual(["Mei", "Ravi"]);
    expect(rows("People")[0]!.querySelector(".count")!.textContent).toBe("2 unread");
    expect(screen.getByRole("link", { name: "Contacts, 3 waiting" }).getAttribute("href")).toBe("#/people");
  });

  it("filters groups and people by name", async () => {
    server();
    await open();
    await waitFor(() => expect(rows("People")).toHaveLength(2));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search chats" }), "mei");
    expect(rows("Groups")).toHaveLength(0);
    expect(screen.getByText("No group matches")).toBeTruthy();
    expect(rows("People")).toHaveLength(1);
  });

  it("marks the chat on screen", async () => {
    server();
    await open(`#/g/${FLAT}/members`);
    expect(rows("Groups").map((r) => r.getAttribute("aria-current"))).toEqual([null, "page"]);
  });

  it("says when a list is empty or could not be read", async () => {
    server({ "GET /v1/groups": () => json({ groups: [] }), "GET /v1/people": () => refusal("CAPABILITY_UNAVAILABLE", 503) });
    render(<App />);
    expect(await screen.findByText("No groups yet")).toBeTruthy();
    expect(await screen.findByText(/Your chats with people could not be read/)).toBeTruthy();
  });

  it("says when signing out fails, and stays signed in", async () => {
    server({ "POST /v1/auth/logout": () => refusal("CAPABILITY_UNAVAILABLE", 503) });
    await open();
    await userEvent.click(screen.getByRole("button", { name: "You, your account" }));
    for (const [name, href] of [["Account and passkeys", "#/account"], ["Security", "#/security"], ["Services", "#/services"]]) {
      expect(screen.getByRole("link", { name: name! }).getAttribute("href")).toBe(href);
    }
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText(/Signing out is unavailable/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });
});

describe("a group's header", () => {
  it("opens on the chat, and marks the section that covers the page", () => {
    expect(parseRoute(`#/g/${TRIP}`)).toEqual({ view: "group", groupId: TRIP, tab: "chat" });
    expect(parseRoute(`#/g/${TRIP}/map`)).toEqual({ view: "group", groupId: TRIP, tab: "map" });
    render(<GroupHeader groupId={TRIP} name="Trip fund" tab="preferences" actions={<span>Live</span>} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Trip fund");
    const tabs = within(screen.getByRole("navigation", { name: "Group sections" })).getAllByRole("link");
    expect(tabs.map((a) => a.textContent)).toEqual(["Chat", "Map", "Money", "Decisions", "Strategies", "Activity", "Members"]);
    expect(tabs.filter((a) => a.hasAttribute("aria-current")).map((a) => [a.textContent, a.getAttribute("aria-current")])).toEqual([["Decisions", "true"]]);
    expect(screen.getByRole("link", { name: "Back to your chats" }).getAttribute("href")).toBe("#/");
  });

  it("gives the money actions the words and addresses of the group's kind", () => {
    function Links({ groupId }: { groupId: string }) {
      const { add, leave } = useMoneyLinks(groupId);
      return <><a href={add.href}>{add.label}</a><a href={leave.href}>{leave.label}</a></>;
    }
    rememberAssetGroup(FLAT);
    render(<><Links groupId={TRIP} /><Links groupId={FLAT} /></>);
    expect(screen.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Deposit", `#/g/${TRIP}/funding`], ["Withdraw", `#/g/${TRIP}/vault`],
      ["Add money", `#/g/${FLAT}/funding`], ["Take out", `#/g/${FLAT}/vault?leave`],
    ]);
  });
});

describe("on a phone", () => {
  const narrow = () => vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));

  it("has the list of chats as its home screen, and leads back to it from other pages", async () => {
    narrow();
    server();
    await open();
    expect(screen.getByRole("navigation", { name: "Main" })).toBeTruthy();
    location.hash = "#/services";
    dispatchEvent(new HashChangeEvent("hashchange"));
    expect((await screen.findByRole("link", { name: "Back to Account" })).getAttribute("href")).toBe("#/account");
    expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
    expect(screen.getByText("Testnet")).toBeTruthy();
  });
});

describe("a phone's way back", () => {
  const uuid = "11111111-1111-4111-8111-111111111111";
  const hex = "ab".repeat(32);
  it.each([
    ["#/wallet", "#/"], ["#/wallet/send", "#/wallet"], ["#/wallet/wallets", "#/wallet"], ["#/wallet/swap", "#/wallet"],
    [`#/wallet/swap/${hex}`, "#/wallet/swap"], [`#/wallet/payments/${hex}`, "#/wallet"], [`#/wallet/receipts/${uuid}`, "#/wallet"],
    [`#/wallet/requests/${uuid}`, "#/wallet"], ["#/account", "#/"], ["#/security", "#/account"], ["#/services", "#/account"],
    ["#/setup", "#/"], ["#/people", "#/"], ["#/business", "#/"], [`#/business/${uuid}`, "#/business"],
  ])("from %s leads to %s, and the header has only that link", (hash, parent) => {
    render(<SlimHeader route={parseRoute(hash)} />);
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([parent]);
  });
});

describe("a group's orb", () => {
  it("is always the same for the same group", () => {
    expect(orbLook(TRIP)).toBe(orbLook(TRIP));
    const looks = new Set(Array.from({ length: 60 }, (_, i) => orbLook(`group-${i}`)));
    expect(looks.size).toBe(5);
    expect(looks.has("silver")).toBe(false);
  });
});
