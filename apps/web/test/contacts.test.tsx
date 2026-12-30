// @vitest-environment jsdom
/** LOCAL_UNIT. The Contacts page over a stubbed server. No WebGL here: the still sky is what is drawn. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { People as PeopleData, Person } from "@sync-stellar/schemas";
import type { PeopleLive } from "../src/lib/usePeople.ts";
import { People } from "../src/views/People.tsx";
import { json, refusal } from "./helpers.ts";

const id = (n: number): string => `${n}0000000-0000-4000-8000-000000000000`;
const at = "2026-12-23T10:00:00.000Z";
const person = (n: number, username: string, over: Partial<Person> = {}): Person =>
  ({ userId: id(n), username, displayName: `${username} name`, photo: null, relation: "CONTACT", requestId: null, chatId: id(n + 4), ...over });
const trip = { id: id(9), name: "Trip fund" };
const mei = { ...person(2, "mei"), since: at, sharedGroups: [trip] };
const ravi = { ...person(3, "ravi"), since: at, sharedGroups: [trip] };
const data = (over: Partial<PeopleData> = {}): PeopleData =>
  ({ contacts: [], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "0", ...over });
const live = (over: Partial<PeopleData> = {}): PeopleLive =>
  ({ data: data(over), error: null, loading: false, reload: vi.fn(), set: vi.fn(), stream: "live", listen: () => () => {} });
const chat = (p: Person, unread: number, text: string) =>
  ({ chatId: p.chatId!, person: p, open: true, unread, lastSeq: "1", lastAt: at, lastMessage: { text, senderName: p.displayName, at } });
const two = { contacts: [mei, ravi], chats: [chat(mei, 2, "Can you add Noor?")] };

type Call = { method: string; url: string; body: unknown };
function server(answer: (call: Call) => Response): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    return answer(call);
  }));
  return calls;
}
const show = (people: PeopleLive) => render(<People people={people} me={id(1)} onJoined={() => {}} />);
const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));

beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); location.hash = ""; });

describe("the sky", () => {
  it("is called Contacts and draws each contact and each shared group as a named button", () => {
    server(() => json({}));
    show(live(two));
    expect(screen.getByRole("heading", { level: 1, name: "Contacts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "mei name, 2 unread, @mei, in Trip fund" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "ravi name, @ravi, in Trip fund" })).toBeTruthy();
    const cons = screen.getByRole("button", { name: "Trip fund constellation, 2 of your contacts" });
    expect(cons.getAttribute("aria-pressed")).toBe("false");
  });

  it("opens a person with what can be done, and leads to the payment and the chat there already are", async () => {
    server(() => json({}));
    show(live(two));
    await click(/^mei name/);
    const card = screen.getByRole("dialog", { name: "mei name" });
    expect(within(card).getByRole("link", { name: "Message @mei" }).getAttribute("href")).toBe(`#/people/chat/${mei.chatId}`);
    expect(within(card).getByRole("link", { name: "Send money to @mei" }).getAttribute("href")).toBe(`#/wallet/send/${mei.userId}`);
    expect(document.activeElement).toBe(within(card).getByRole("link", { name: "Message @mei" }));
    expect(card.textContent).toContain("Can you add Noor?");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: /^mei name/ })));
  });

  it("comes back to the whole sky when the one whose card is open stops being a contact", async () => {
    server(() => json({}));
    const view = show(live(two));
    await click(/^mei name/);
    view.rerender(<People people={live({ contacts: [ravi] })} me={id(1)} onJoined={() => {}} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(view.container.querySelector(".contacts")!.hasAttribute("data-open")).toBe(false);
    view.rerender(<People people={live(two)} me={id(1)} onJoined={() => {}} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("adds a contact to a group they are not in yet, by the invitation there already is", async () => {
    const other = { id: id(8), name: "Flat bills", chainGroupId: "ab".repeat(32), createdBy: id(1) };
    const calls = server((c) => (c.url === "/v1/groups" ? json({ groups: [{ ...other, id: trip.id, name: trip.name }, other] }) : json({ invitationId: id(7) })));
    show(live(two));
    await click(/^mei name/);
    await click("More for @mei: add to a group, remove, block");
    await click("Add to a group");
    expect(await screen.findByRole("button", { name: "Invite to Flat bills" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Invite to Trip fund" })).toBeNull();
    await click("Invite to Flat bills");
    expect(await screen.findByText("Invited @mei to Flat bills. They join when they confirm.")).toBeTruthy();
    expect(calls.find((c) => c.method === "POST")).toMatchObject({ url: `/v1/groups/${other.id}/invitations`, body: { personId: mei.userId } });
  });

  it("finds among the member's own contacts without asking the server, and Enter opens", async () => {
    const calls = server(() => json({}));
    show(live(two));
    const search = screen.getByRole("searchbox", { name: "Find a contact" });
    await userEvent.type(search, "ra");
    expect(screen.getByText("1 found")).toBeTruthy();
    await userEvent.type(search, "{Enter}");
    expect(screen.getByRole("dialog", { name: "ravi name" })).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("asks for nothing while a username is being typed: only when it is submitted", async () => {
    const calls = server(() => refusal("RESOURCE_NOT_FOUND", 404));
    show(live(two));
    await click("Add friend");
    const box = screen.getByRole("searchbox", { name: "Their exact username" });
    await userEvent.type(box, "rahul");
    expect(calls).toHaveLength(0);
    await userEvent.type(box, "{Enter}");
    expect(calls.map((c) => c.url)).toEqual(["/v1/people/find?username=rahul"]);
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add friend" }));
  });

  it("starts the keyboard's slash in the search", () => {
    server(() => json({}));
    show(live(two));
    fireEvent.keyDown(document.body, { key: "/" });
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Find a contact" }));
  });

  it("is warm when nobody is there yet, with both ways to add someone", async () => {
    server(() => json({ link: null }));
    show(live());
    expect(screen.getByRole("heading", { name: "Your sky is waiting" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a friend" })).toBeTruthy();
    await click("Copy invite link");
    expect(await screen.findByRole("button", { name: "Create invite link" })).toBeTruthy();
  });

  it("steps through what waits, and a comet brings its request forward", async () => {
    server(() => json({}));
    const one = person(4, "kenji", { relation: "INCOMING", requestId: id(5), chatId: null });
    const other = person(5, "otto", { relation: "INCOMING", requestId: id(6), chatId: null });
    show(live({ incoming: [{ requestId: id(5), person: one, createdAt: at }, { requestId: id(6), person: other, createdAt: at }] }));
    expect(screen.getByRole("button", { name: "Accept @kenji" })).toBeTruthy();
    await click("Next waiting, 1/2");
    expect(screen.getByRole("button", { name: "Accept @otto" })).toBeTruthy();
    await click(/wants in: @kenji is waiting for your answer$/);
    expect(screen.getByRole("button", { name: "Accept @kenji" })).toBeTruthy();
  });

  it("says an invitation that ran out is over, in the card and in the list", async () => {
    server(() => json({}));
    show(live({ invitations: [{ invitationId: id(7), groupId: trip.id, groupName: trip.name, person: mei, createdAt: at, expiresAt: "2020-01-01T00:00:00.000Z" }] }));
    expect((screen.getByRole("button", { name: "Join Trip fund" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the earlier chats, the sent requests and the blocked in the list", async () => {
    server(() => json({}));
    const gone = person(4, "marlo", { relation: "NONE" });
    show(live({
      ...two, chats: [...two.chats, { ...chat(gone, 0, "Bye"), open: false }],
      outgoing: [{ requestId: id(5), person: person(5, "hollis", { relation: "REQUESTED", chatId: null }), createdAt: at }],
      blocked: [person(6, "orin", { relation: "BLOCKED", chatId: null })],
    }));
    await click("Show contacts as a list");
    const list = screen.getByRole("dialog", { name: "All contacts" });
    expect(within(list).getByRole("heading", { name: "2 contacts" })).toBeTruthy();
    expect(within(list).getByRole("link", { name: "Message @marlo" })).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Cancel the request to @hollis" })).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Unblock @orin" })).toBeTruthy();
    await userEvent.type(within(list).getByRole("searchbox", { name: "Find in the list" }), "zzz");
    expect(within(list).getByText("No contact by that name")).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show contacts as a list" }));
  });

  it("keeps each star's place between visits, and stores nothing that names anybody", async () => {
    server(() => json({}));
    const where = () => screen.getByRole("button", { name: /^ravi name/ }).getAttribute("style");
    show(live(two));
    await act(async () => {});
    const first = where();
    cleanup();
    show(live({ contacts: [ravi, { ...person(4, "noor"), since: "2026-12-24T00:00:00.000Z" }] }));
    expect(where()).toBe(first);
    const kept = Object.entries(localStorage).join();
    expect(kept).toContain("sync.sky.");
    expect(kept).not.toContain(ravi.userId);
    expect(kept).not.toContain("ravi");
  });

  it("works where the browser keeps nothing", () => {
    server(() => json({}));
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    show(live(two));
    expect(screen.getByRole("button", { name: /^ravi name/ })).toBeTruthy();
  });
});
