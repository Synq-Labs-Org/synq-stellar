// @vitest-environment jsdom
/** LOCAL_UNIT. "You two differ" and "What I understood": what is shown, what is sent, and every way it can fail. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMarks, ChatEvent } from "@sync-stellar/schemas";
import { agreed, card, item, items, mark, marks, sixteen, two } from "../.storybook/wishes.ts";
import { announceMemoryNews, AssistantOn, WishesOn } from "../src/lib/assistant.ts";
import { Chat } from "../src/views/Chat.tsx";
import { Differ, SETTLE_MS } from "../src/views/assistant/Differ.tsx";
import { Understood } from "../src/views/assistant/Understood.tsx";
import { chatEventFor } from "./app-fixtures.ts";
import { GROUP, json, refusal } from "./helpers.ts";

interface Sent { method: string; path: string; body: unknown; key: string | null }
let sent: Sent[] = [];
function server(answer: (request: Sent) => Response | Promise<Response>): void {
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const request = {
      method: init?.method ?? "GET", path: String(input), key: new Headers(init?.headers).get("idempotency-key"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined,
    };
    sent.push(request);
    return answer(request);
  }));
}
const writes = () => sent.filter((r) => r.method !== "GET");
const reads = (first: AssistantMarks, then: AssistantMarks = first, changed: (r: Sent) => Response | Promise<Response> = () => json({ ok: true, reason: null })) => {
  let n = 0;
  server((r) => (r.method === "GET" ? json(n++ === 0 ? first : then) : changed(r)));
};
const events: ChatEvent[] = [];
const differ = () => render(<ol><Differ groupId={GROUP} events={events} stream="live" /></ol>);
const slider = () => screen.findByRole<HTMLInputElement>("slider", { name: /Your mark/ });
const drag = async (value: number) => {
  const input = await slider();
  fireEvent.change(input, { target: { value: String(value) } });
  fireEvent.blur(input);
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); localStorage.clear(); location.hash = ""; });

describe("the card", () => {
  it("shows each person's mark and words, one slider for one's own, and says once that a mark is no vote", async () => {
    reads(marks(two, card([mark(0, 5000), mark(1, 3000)], { coin: "XLM" })));
    differ();
    expect(await screen.findAllByRole("heading", { name: "You two differ" })).toHaveLength(2);
    expect(screen.getAllByRole("slider")).toHaveLength(2);
    expect(screen.getAllByText("keep 30% in cash")).toHaveLength(2);
    expect(screen.getAllByText(/not a vote or a signature/)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Fill the form" })).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("shows sixteen marks, and nothing to move where the reader has none", async () => {
    reads(marks(sixteen));
    differ();
    await screen.findByRole("heading", { name: "You differ" });
    expect(screen.getAllByText("Their words")).toHaveLength(15);
    cleanup();
    reads(marks(card([mark(1, 5000), mark(2, 3000)])));
    differ();
    await screen.findByRole("heading", { name: "They differ" });
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.queryByRole("button", { name: "Take my mark back" })).toBeNull();
  });

  it("is nothing while first read, when there is nothing, and when switched off", async () => {
    for (const answer of [() => new Promise<Response>(() => {}), () => json(marks()), () => json({ on: false, cards: [] })]) {
      server(answer);
      const { container, unmount } = differ();
      await act(async () => {});
      expect(container.querySelector("li")).toBeNull();
      unmount();
    }
  });

  it("says it is not known when it cannot be read, and reads again", async () => {
    let fail = true;
    server(() => (fail ? refusal("INTERNAL", 500) : json(marks(two))));
    differ();
    await screen.findByText(/Whether you differ is not known/);
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("heading", { name: "You two differ" });
  });

  it("keeps the last reading and lets nothing be moved while offline or unreadable", async () => {
    let fail = false;
    server(() => (fail ? refusal("INTERNAL", 500) : json(marks(two))));
    differ();
    await slider();
    fail = true;
    act(() => announceMemoryNews({ groupId: GROUP }));
    await screen.findByText(/as last read/);
    expect((await slider()).disabled).toBe(true);
    act(() => { window.dispatchEvent(new Event("offline")); });
    await screen.findByText(/You are offline/);
  });

  it("sends one move once the hand rests, with the number it saw, and only one's own", async () => {
    reads(marks(two), marks(card([mark(0, 4200, { revision: 2 }), mark(1, 3000)])));
    differ();
    const input = await slider();
    fireEvent.change(input, { target: { value: "45" } });
    fireEvent.change(input, { target: { value: "42" } });
    await waitFor(() => expect(writes()).toHaveLength(1), { timeout: SETTLE_MS + 2000 });
    expect(writes()[0]).toMatchObject({ method: "PUT", body: { coin: "USDC", bps: 4200, revision: 1 } });
    await act(async () => {});
    expect(writes()).toHaveLength(1);
  });

  it.each([
    ["CHANGED", /changed meanwhile/], ["TOO_FAST", /Too many moves/], ["NOT_FOUND", /mark is gone/], ["OFF", /switched off/],
  ])("says when a move is refused as %s, and goes back to what is held", async (reason, words) => {
    reads(marks(two), marks(two), () => json({ ok: false, reason }));
    differ();
    await drag(40);
    await screen.findByText(words);
    expect((await slider()).value).toBe("50");
  });

  it("does not claim a move whose answer was lost, and asks again with the same key", async () => {
    let lost = true;
    reads(marks(two), marks(two), () => (lost ? Promise.reject(new TypeError("Failed to fetch")) : json({ ok: true, reason: null })));
    differ();
    await drag(40);
    await screen.findByText(/Not known whether your mark moved/);
    lost = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toEqual(writes()[0]);
  });

  it("follows another person's move, and takes a withdrawn card away", async () => {
    reads(marks(two), marks(card([mark(0, 5000), mark(1, 4500, { movedAt: "2026-12-25T10:45:00.000Z" })])));
    differ();
    await screen.findByText("30%");
    act(() => announceMemoryNews({ groupId: GROUP }));
    await screen.findByText("45%");
    expect(document.body.textContent).toContain("Ravi Example · moved");
    reads(marks());
    act(() => announceMemoryNews({ groupId: GROUP }));
    await waitFor(() => expect(screen.queryByRole("heading")).toBeNull());
  });

  it("takes one's own mark back", async () => {
    reads(marks(two), marks());
    differ();
    await userEvent.click(await screen.findByRole("button", { name: "Take my mark back" }));
    await waitFor(() => expect(screen.queryByRole("heading")).toBeNull());
    expect(writes()).toMatchObject([{ method: "POST", path: `/v1/groups/${GROUP}/assistant/marks/withdraw`, body: { coin: "USDC" } }]);
  });

  it("opens the rules form from equal marks and sends nothing else", async () => {
    const ref = "00000000-0000-4000-8000-00000000000f";
    reads(marks(agreed), marks(agreed), () => json({ ref, reason: null }));
    differ();
    await screen.findByRole("heading", { name: "You agree" });
    await userEvent.click(screen.getByRole("button", { name: "Fill the form" }));
    await waitFor(() => expect(location.hash).toBe(`#/g/${GROUP}/mandate?draft=${ref}`));
    expect(writes().map((r) => r.path)).toEqual([`/v1/groups/${GROUP}/assistant/marks/fill`]);
  });

  it.each([["CHANGED", /marks changed/], ["OFF", /cannot fill/]])("stays when filling is refused as %s", async (reason, words) => {
    reads(marks(agreed), marks(agreed), () => json({ ref: null, reason }));
    differ();
    await userEvent.click(await screen.findByRole("button", { name: "Fill the form" }));
    await screen.findByText(words);
    expect(location.hash).toBe("");
  });

  it("hides an agreement until something about it changes", async () => {
    reads(marks(agreed));
    const first = differ();
    await userEvent.click(await screen.findByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("heading")).toBeNull();
    first.unmount();
    reads(marks({ ...agreed, marks: agreed.marks.map((m) => ({ ...m, bps: 3500, revision: m.revision + 1 })) }));
    differ();
    await screen.findByRole("heading", { name: "You agree" });
  });

  it("is in the chat with the AI off, and not there with the switch off", async () => {
    reads(marks(two));
    const chat = (wishes: boolean) => render(
      <AssistantOn.Provider value={false}><WishesOn.Provider value={wishes}>
        <Chat groupId={GROUP} events={[chatEventFor("1", { text: "hello" })]} names={() => "Ada"} me="u1" onPosted={() => {}} />
      </WishesOn.Provider></AssistantOn.Provider>);
    const on = chat(true);
    await screen.findByRole("heading", { name: "You two differ" });
    on.unmount();
    sent = [];
    chat(false);
    await act(async () => {});
    expect(sent.filter((r) => r.path.includes("assistant"))).toEqual([]);
  });
});

describe("what I understood", () => {
  const TURN = "00000000-0000-4000-8000-0000000000bb";
  const show = () => render(<WishesOn.Provider value={true}><Understood turnId={TURN} groupId={GROUP} /></WishesOn.Provider>);
  const open = () => userEvent.click(screen.getByRole("button", { name: "What I understood" }));
  const done = { ok: true, id: "00000000-0000-4000-8000-0000000000aa", reason: null };
  const list = (kept: (r: Sent) => Response | Promise<Response> = () => json(done)) => server((r) => (r.method === "GET" ? json({ items }) : kept(r)));

  it("is not drawn with the switch off, and reads nothing until it is opened", () => {
    list();
    const { container } = render(<Understood turnId={TURN} groupId={GROUP} />);
    expect(container.innerHTML).toBe("");
    show();
    expect(sent).toEqual([]);
  });

  it("quotes each with whose words, and offers to keep only one's own that may be kept", async () => {
    list();
    show();
    await open();
    await screen.findByText("keep 30% in cash");
    expect(screen.getAllByRole("button", { name: "Remember this" })).toHaveLength(1);
    expect(screen.getByText("Fine in a draft, never remembered")).toBeTruthy();
    expect(screen.getByText("Sync doesn't keep this.")).toBeTruthy();
    expect(screen.getByText("Remembered")).toBeTruthy();
    expect(writes()).toEqual([]);
  });

  it.each([["Everyone here", GROUP], ["Only me", null]])("asks who will see it and keeps it for '%s'", async (choice, groupId) => {
    list();
    show();
    await open();
    await userEvent.click(await screen.findByRole("button", { name: "Remember this" }));
    expect(writes()).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: choice }));
    await waitFor(() => expect(writes()).toMatchObject([{
      method: "POST", path: "/v1/assistant/wishes", body: { groupId, topic: "GOAL", words: item().words, sourceMessageId: item().messageId },
    }]));
  });

  it("says nothing was found, and not known when it cannot be read", async () => {
    server(() => json({ items: [] }));
    show();
    await open();
    await screen.findByText("Nothing that I could keep.");
    cleanup();
    server(() => new Promise<Response>(() => {}));
    show();
    await open();
    expect(screen.getByRole("status").textContent).toBe("Reading…");
    cleanup();
    server(() => refusal("INTERNAL", 500));
    show();
    await open();
    await screen.findByText(/Not known\./);
  });

  it("drops quotes it can no longer read", async () => {
    let fail = false;
    server(() => (fail ? refusal("INTERNAL", 500) : json({ items })));
    show();
    await open();
    await screen.findByText("keep 30% in cash");
    fail = true;
    act(() => announceMemoryNews({ groupId: GROUP }));
    await screen.findByText(/Not known\./);
    expect(screen.queryByText("keep 30% in cash")).toBeNull();
  });

  it("says when keeping is refused", async () => {
    list(() => json({ ok: false, id: null, reason: "TOO_MANY" }));
    show();
    await open();
    await userEvent.click(await screen.findByRole("button", { name: "Remember this" }));
    await userEvent.click(screen.getByRole("button", { name: "Only me" }));
    await screen.findByText(/no room for another/);
  });

  it("does not claim a keep whose answer was lost, and asks again with the same key", async () => {
    list(() => Promise.reject(new TypeError("Failed to fetch")));
    show();
    await open();
    await userEvent.click(await screen.findByRole("button", { name: "Remember this" }));
    await userEvent.click(screen.getByRole("button", { name: "Only me" }));
    await screen.findByText(/Not known whether it was kept/);
    await userEvent.click(screen.getByRole("button", { name: "Only me" }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]!.key).toBe(writes()[0]!.key);
  });
});
