// @vitest-environment jsdom
/** LOCAL_UNIT. Where bill cards stand in a chat: after the message each followed, in the group chat and a direct one. */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BillDto, ChatEvent, Goal, People, Person } from "@sync-stellar/schemas";
import { ASSET_IDS } from "../src/lib/requests.ts";
import type { PeopleLive } from "../src/lib/usePeople.ts";
import { Chat } from "../src/views/Chat.tsx";
import { DirectChat } from "../src/views/DirectChat.tsx";
import { json, refusal } from "./helpers.ts";

const id = (n: number): string => `${String(n).padEnd(8, "0")}-0000-4000-8000-000000000000`;
const at = "2026-12-23T10:00:00.000Z";
const [ME, BEN, GROUP, CHAT] = [id(1), id(2), id(5), id(6)];

const bill = (n: number, afterSeq: string, title: string): BillDto => ({
  id: id(n), creatorId: ME, direction: "OWED_TO_ME", private: false, groupId: GROUP, chatId: null, afterSeq, createdAt: at,
  assetId: ASSET_IDS.XLM, totalAtoms: "40000000", ownAtoms: "20000000", title,
  parts: [{ id: id(n + 1), personId: BEN, label: null, amountAtoms: "20000000", state: "waiting", mine: false, requestId: id(n + 2), sealed: null,
    linkExpiresAt: null, remindedAt: null, paidAt: null, txHash: null, expiresAt: null }],
} as BillDto);
/** As the server sends them: newest first. */
let bills: BillDto[] = [];
function server(messages: unknown[] = []): void {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = url.split("?")[0]!;
    if (path.endsWith("/bills")) return json({ bills, can: { split: true, link: true, ask: true, pay: true } });
    if (path.endsWith("/messages")) return json({ messages, cursor: "9", open: true });
    if (path.endsWith("/cards")) return json({ cards: [], cursor: "0" });
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
}
const said = (seq: string): ChatEvent => ({ id: `${seq.padStart(8, "0")}-0000-4000-8000-000000000000`, groupId: GROUP, seq, actor: BEN, kind: "MESSAGE", payload: { text: `message ${seq}` }, occurredAt: at } as unknown as ChatEvent);
const chat = (events: ChatEvent[]) =>
  <Chat groupId={GROUP} events={events} names={() => "Ben"} me={ME} colours={new Map([[ME, 0], [BEN, 1]])} onPosted={() => {}} />;
/** The messages and the cards' titles, top to bottom. */
const order = () => [...document.querySelectorAll("ol.messages h2, ol.messages .bubble, ol.messages .message p")]
  .map((e) => e.textContent!.trim()).filter((t, i, all) => t && all.indexOf(t) === i);

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("bill cards in a chat", () => {
  it("keeps a card and its open pay sheet while the bills cannot be read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const owed = bill(70, "6", "Dinner");
    bills = [{ ...owed, creatorId: BEN, direction: "I_OWE", parts: [{ ...owed.parts[0]!, personId: ME, mine: true }] }];
    server();
    render(chat([said("6")]));
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(await screen.findByRole("button", { name: "Pay 2" }));
    expect(screen.getByRole("dialog", { name: "Pay" })).toBeTruthy();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("the line went"); }));
    await vi.advanceTimersByTimeAsync(20_000);
    await screen.findByText("The bills could not be read just now.");
    expect(screen.getByRole("dialog", { name: "Pay" })).toBeTruthy();
    expect(screen.getAllByText("Dinner").length).toBeGreaterThan(0);
    vi.useRealTimers();
  });

  it("stand where they were made, and stay put as messages and bills arrive", async () => {
    // Messages from 5 on are loaded; one bill is older than any of them, two were made at one place.
    bills = [bill(70, "6", "Second at six"), bill(80, "6", "First at six"), bill(90, "2", "Older than the page")];
    server();
    const view = render(chat([said("5"), said("6"), said("8")]));
    await screen.findByText("First at six");
    // A card's title is one step under the chat's own heading, so that no level is skipped.
    expect(screen.getByRole("heading", { level: 2, name: "First at six" })).toBeTruthy();
    expect(order()).toEqual(["Older than the page", "message 5", "message 6", "First at six", "Second at six", "message 8"]);

    // What is open on a card stays open while a message arrives after it and another bill arrives live.
    await userEvent.click(screen.getAllByRole("button", { name: "More for Ben" }).at(-1)!);
    const more = () => screen.queryAllByRole("button", { name: "Paid outside Sync" }).length;
    expect(more()).toBe(1);
    bills = [bill(40, "9", "Just made"), ...bills];
    view.rerender(chat([said("5"), said("6"), said("8"), said("9")]));
    await screen.findByText("Just made");
    expect(order()).toEqual(["Older than the page", "message 5", "message 6", "First at six", "Second at six", "message 8", "message 9", "Just made"]);
    expect(more()).toBe(1);
    view.rerender(chat([said("5"), said("6"), said("8"), said("9"), said("10")]));
    await waitFor(() => expect(order().at(-1)).toBe("message 10"));
    expect(order().at(-2)).toBe("Just made");
  });

  it("stand where they were made in a direct chat too", async () => {
    bills = [{ ...bill(70, "2", "Between the two"), groupId: null, chatId: CHAT }, { ...bill(90, "0", "Before anything"), groupId: null, chatId: CHAT }];
    server(["1", "2", "3"].map((seq) => ({ id: id(Number(seq)), chatId: CHAT, seq, senderId: BEN, text: `message ${seq}`, sentAt: at })));
    const ben: Person = { userId: BEN, username: "ben", displayName: "Ben", photo: null, relation: "CONTACT", requestId: null, chatId: CHAT };
    const data: People = { contacts: [ben], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "0" };
    const people: PeopleLive = { data, error: null, loading: false, reload: vi.fn(), set: vi.fn(), stream: "live", listen: () => () => {} };
    render(<DirectChat chatId={CHAT} me={ME} people={people} />);
    await screen.findByText("Between the two");
    await screen.findByText("message 3");
    expect(order()).toEqual(["Before anything", "message 1", "message 2", "Between the two", "message 3"]);
  });
});

describe("a goal card and a bill card in one chat", () => {
  it("both show, each where it was made", async () => {
    const [USER, BO] = [`C${"A".repeat(55)}`, `C${"B".repeat(55)}`];
    const tx = "ab".repeat(32);
    const goal: Goal = {
      id: "cd".repeat(32), groupId: GROUP, contract: USER, title: "Boat", note: "", creatorId: BEN, asset: "XLM",
      terms: { creator: USER, members: [USER, BO], token: USER, payee: BO, target: "100000000", deadline: "4000000000", noteHash: "ef".repeat(32), salt: "12".repeat(32) },
      members: [{ address: USER, personId: ME }, { address: BO, personId: BEN }], payeeId: null, state: "OPEN", raisedAtoms: "0", fullAt: "0",
      givers: [], myAddress: USER, current: true, fromVault: false, createdTx: tx, payment: null, pending: [], declinedIds: [], returned: [],
      blocked: { payee: false, members: [] },
    };
    bills = [bill(70, "3", "Lunch"), bill(90, "1", "Taxi")];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = url.split("?")[0]!;
      if (path.endsWith("/bills")) return json({ bills, can: { split: true, link: true, ask: true, pay: true } });
      if (path.endsWith("/goals")) return json({ goals: [goal], creating: false });
      return refusal("CAPABILITY_UNAVAILABLE", 503);
    }));
    const started = { ...said("2"), kind: "TX_STATE", payload: { executionId: id(50), transaction: tx, state: "CONFIRMED", ledger: 1, finality: "CONFIRMED", txHash: tx, action: "GOAL_CREATE" } } as unknown as ChatEvent;
    render(chat([said("1"), started, said("3")]));
    await screen.findByText("Boat");
    await screen.findByText("Lunch");
    const shown = [...document.querySelectorAll("ol.messages > li")].map((li) => ["Taxi", "Boat", "Lunch", "message 1", "message 3"].find((t) => li.textContent!.includes(t))).filter(Boolean);
    expect(shown).toEqual(["message 1", "Taxi", "Boat", "message 3", "Lunch"]);
  });
});

describe("what a switched-off server offers", () => {
  it("shows no button that cannot work", async () => {
    bills = [bill(70, "1", "Old dinner")];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.split("?")[0]!.endsWith("/bills")
      ? json({ bills, can: { split: false, link: false, ask: false, pay: false } }) : refusal("CAPABILITY_UNAVAILABLE", 503)));
    render(chat([said("2")]));
    await screen.findByText("Old dinner");
    expect(screen.queryByRole("button", { name: "Split a bill" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Remind|Copy link|Pay )/ })).toBeNull();
    // Ending a part still works.
    expect(screen.getByRole("button", { name: "More for Ben" })).toBeTruthy();
  });
});
