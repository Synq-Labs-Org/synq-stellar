// @vitest-environment jsdom
/** LOCAL_UNIT. The person beside a direct chat: what is offered and what is open between the two. */
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { People, Person } from "@sync-stellar/schemas";
import { ASSET_IDS } from "../src/lib/requests.ts";
import type { PeopleLive } from "../src/lib/usePeople.ts";
import { DirectChat } from "../src/views/DirectChat.tsx";
import { json, refusal } from "./helpers.ts";

const id = (n: number): string => `${n}0000000-0000-4000-8000-000000000000`;
const at = "2026-12-23T10:00:00.000Z";
const mei: Person = { userId: id(3), username: "mei", displayName: "Mei Example", photo: null, relation: "CONTACT", requestId: null, chatId: id(6) };
const live = (over: Partial<People> = {}): PeopleLive => ({
  data: { contacts: [mei], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "0", ...over },
  error: null, loading: false, reload: vi.fn(), set: vi.fn(), stream: "live", listen: () => () => {},
});
const request = {
  id: id(7), direction: "INCOMING", personId: id(3), assetId: ASSET_IDS.USDC, amountAtoms: "50000000", note: null,
  createdAt: at, expiresAt: at, state: "open", ending: null, attention: null, intentId: null, payments: [],
};

function server(cards: unknown[] | null): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call = `${init.method ?? "GET"} ${url.split("?")[0]}`;
    calls.push(call);
    if (call.endsWith("/messages")) return json({ messages: [{ id: id(1), chatId: id(6), seq: "1", senderId: id(1), text: "mine", sentAt: at }], cursor: "1", open: true });
    if (call.endsWith("/cards")) return cards ? json({ cards, cursor: "1" }) : refusal("CAPABILITY_UNAVAILABLE", 503);
    return json({ ok: true });
  }));
  return calls;
}
const open = async (people = live()) => {
  render(<DirectChat chatId={id(6)} me={id(1)} people={people} />);
  await screen.findByText("mine");
  return within(screen.getByRole("complementary", { name: "About @mei" }));
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the person beside a direct chat", () => {
  it("offers sending and asking, and lists the open requests between the two", async () => {
    server([{ id: id(7), seq: "1", afterSeq: "1", kind: "REQUEST", createdAt: at, request, receipt: null, intentId: null }]);
    const side = await open();
    expect((await side.findByRole("link", { name: "Send money to @mei" })).getAttribute("href")).toBe(`#/wallet/send/${id(3)}`);
    expect(side.getByRole("link", { name: /From 5 USDC/ }).getAttribute("href")).toBe(`#/wallet/requests/${id(7)}`);
    await userEvent.click(side.getByRole("button", { name: "Request money from @mei" }));
    expect(screen.getByRole("form", { name: "Request money" })).toBeTruthy();
    // Your own message shows its time; who wrote it is there for a screen reader.
    expect(screen.getByText("You").className).toBe("sr-only");
  });

  it("says nothing about requests or money where the server has none", async () => {
    server(null);
    const side = await open();
    expect(side.queryByText(/Open requests|No open requests/)).toBeNull();
    expect(side.queryByRole("link", { name: /Send money/ })).toBeNull();
  });

  it.each([
    ["Remove @mei", "Remove", `DELETE /v1/people/contacts/${id(3)}`, "Removed @mei."],
    ["Block @mei", "Block", null, "Blocked @mei."],
  ] as const)("asks before %s", async (name, yes, call, said) => {
    const calls = server([]);
    const people = live();
    const side = await open(people);
    await userEvent.click(side.getByRole("button", { name }));
    expect(calls.filter((c) => /contacts|blocks/.test(c))).toEqual([]);
    await userEvent.click(side.getByRole("button", { name: yes }));
    expect(await side.findByText(said)).toBe(document.activeElement);
    const changed = calls.filter((c) => /contacts|blocks/.test(c));
    expect(changed).toHaveLength(1);
    if (call) expect(changed[0]).toBe(call);
    expect(people.reload).toHaveBeenCalled();
  });

  it("offers to unblock somebody blocked by you", async () => {
    server([]);
    const side = await open(live({ contacts: [], blocked: [{ ...mei, relation: "BLOCKED" }], chats: [{ chatId: id(6), person: mei, open: false, unread: 0, lastSeq: "1", lastAt: at }] }));
    expect(side.getByRole("button", { name: "Unblock @mei" })).toBeTruthy();
    expect(side.queryByRole("button", { name: "Block @mei" })).toBeNull();
  });
});
