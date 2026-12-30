// @vitest-environment jsdom
/** LOCAL_UNIT. Sync in the group chat over a made-up server: off changes nothing, and a private question never reaches the group. */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@sync-stellar/schemas";
import { announceMemoryNews, AssistantOn } from "../src/lib/assistant.ts";
import { openEventStream } from "../src/lib/stream.ts";
import { Chat } from "../src/views/Chat.tsx";
import { HOLD_MS } from "../src/views/assistant/useSync.tsx";
import { chatEventFor } from "./app-fixtures.ts";
import { answer, BLOCKS, MESSAGE_ID, NOTICE, status, turn } from "./assistant-fixtures.ts";
import { chatEvent, GROUP, json, refusal } from "./helpers.ts";

const ME = "cccccccc-1111-4111-8111-cccccccccccc";
const RAVI = "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb";
/** The card and the note wait for the app's own answer first. */
const LATER = { timeout: HOLD_MS + 2000 };
const names = (id: string): string => (id === ME ? "Ada" : id === RAVI ? "Sync" : "a member");
const said = (seq: string, text: string, actor = RAVI): ChatEvent => ({ ...chatEventFor(seq, { text }), actor });

interface Call { method: string; path: string; body: Record<string, unknown> | null; key: string | null }
interface World {
  status: ReturnType<typeof status>;
  groupTurns: unknown[]; privateTurns: unknown[];
  /** Answers that replace the usual one, by "METHOD /path". */
  reply: Map<string, () => Response | Promise<Response>>;
  calls: Call[];
  events: ChatEvent[];
}

function server(over: Partial<World> = {}): World {
  const world: World = { status: status(), groupTurns: [], privateTurns: [], reply: new Map(), calls: [], events: [], ...over };
  let seq = 100;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const path = url.split("?")[0]!;
    world.calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : null, key: new Headers(init.headers).get("idempotency-key") });
    const special = world.reply.get(`${method} ${path}`);
    if (special) return special();
    if (path.endsWith("/messages")) return json({ ...chatEvent(String(++seq), "MESSAGE", JSON.parse(String(init.body))), actor: ME });
    if (method === "GET" && path === `/v1/groups/${GROUP}/assistant`) return json(world.status);
    if (path === `/v1/groups/${GROUP}/assistant/turns`) return json({ turns: world.groupTurns });
    if (method === "GET" && path === "/v1/assistant/turns") return json({ turns: world.privateTurns });
    if (method === "POST" && (path === "/v1/assistant/turns" || path.endsWith("/catch-up"))) return json({ turn: { id: turn().id, state: "QUEUED" }, reason: null, sentence: null });
    return json({ ok: true, reason: null, sentence: null });
  }));
  return world;
}

function Page({ on, events }: { on: boolean; events: readonly ChatEvent[] }) {
  const [list, setList] = useState(events);
  return (
    <AssistantOn.Provider value={on}>
      <Chat groupId={GROUP} events={list} names={names} me={ME} onPosted={(event) => setList((all) => [...all, event])} />
    </AssistantOn.Provider>
  );
}
const open = (events: readonly ChatEvent[] = [said("1", "hello")], on = true) => render(<Page on={on} events={events} />);
const posts = (world: World) => world.calls.filter((c) => c.path.endsWith("/messages"));
const changes = (world: World) => world.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.replace(GROUP, "g")}`);
const box = () => screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
const privateBox = () => screen.getByRole("textbox", { name: "Question only you see" }) as HTMLTextAreaElement;
const ready = () => screen.findByRole("button", { name: "Ask Sync" });
const goPrivate = async () => {
  await userEvent.click(await ready());
  await userEvent.click(screen.getByRole("option", { name: /only me/ }));
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("with the AI off", () => {
  it("asks nothing and draws nothing of Sync's, even for a message that calls it", async () => {
    const world = server();
    const { container } = open([said("1", "@Sync what is my share?", ME)], false);
    await userEvent.type(box(), "@Sync hello{Enter}");
    await waitFor(() => expect(posts(world)).toHaveLength(1));
    expect(world.calls).toEqual([expect.objectContaining({ method: "POST", path: `/v1/groups/${GROUP}/messages` })]);
    expect(container.querySelector('[class*="sync-"], [data-event], [data-only-me], img')).toBeNull();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask Sync" })).toBeNull();
  });
  it("is the same page as when nothing provides the switch", () => {
    server();
    const events = [chatEventFor("1", { role: "CREATOR" }, "MEMBER_JOINED"), said("2", "@Sync hi")];
    const bare = render(<Chat groupId={GROUP} events={events} names={names} me={ME} onPosted={() => {}} />).container.innerHTML;
    cleanup();
    expect(open(events, false).container.innerHTML).toBe(bare);
  });
});

describe("a failing AI", () => {
  it("leaves the chat as it was", async () => {
    const world = server({ reply: new Map([[`GET /v1/groups/${GROUP}/assistant`, () => refusal("INTERNAL", 500)]]) });
    open();
    await waitFor(() => expect(world.calls).toHaveLength(1));
    expect(screen.queryByRole("button", { name: "Ask Sync" })).toBeNull();
    await userEvent.type(box(), "@Sync still works{Enter}");
    await waitFor(() => expect(posts(world)).toHaveLength(1));
    expect(screen.getByText("@Sync still works")).toBeTruthy();
  });

  it("shows a plain refusal with Try again when Sync's reads are rate-limited", async () => {
    const world = server({
      reply: new Map([
        [`GET /v1/groups/${GROUP}/assistant`, () => refusal("RATE_LIMITED", 429)],
      ]),
    });
    open();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Too many requests");
    world.reply.delete(`GET /v1/groups/${GROUP}/assistant`);
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await ready();
  });

  it("shows a plain refusal with Try again when group answers are rate-limited", async () => {
    const world = server({
      groupTurns: [turn()],
      reply: new Map([
        [`GET /v1/groups/${GROUP}/assistant/turns`, () => refusal("RATE_LIMITED", 429)],
      ]),
    });
    open([said("2", "@Sync what do we hold?", ME)]);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Too many requests");
    world.reply.delete(`GET /v1/groups/${GROUP}/assistant/turns`);
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await screen.findByText(/The group holds/);
  });
});

describe("a private question", () => {
  const nothingPosted = (world: World) => expect(posts(world)).toEqual([]);

  it("is sent to Sync alone, whether it is sent by the key or by the button", async () => {
    const world = server();
    open();
    await goPrivate();
    await userEvent.type(privateBox(), "what is my share?{Enter}");
    await waitFor(() => expect(privateBox().value).toBe(""));
    await userEvent.type(privateBox(), "@Sync and in XLM?");
    await userEvent.click(screen.getByRole("button", { name: "Ask privately" }));
    await waitFor(() => expect(privateBox().value).toBe(""));
    await userEvent.click(screen.getByRole("button", { name: "My share" }));
    nothingPosted(world);
    expect(world.calls.filter((c) => c.method === "POST").map((c) => [c.path, c.body])).toEqual([
      ["/v1/assistant/turns", { groupId: GROUP, question: "what is my share?" }],
      ["/v1/assistant/turns", { groupId: GROUP, question: "@Sync and in XLM?" }],
      ["/v1/assistant/turns", { groupId: GROUP, question: "What is my share?" }],
    ]);
  });

  it.each([
    ["refused", () => json({ turn: null, reason: "BUDGET_ALL", sentence: "Today's limit is reached. Everything else works." })],
    ["answered with an error", () => refusal("INTERNAL", 500)],
    ["lost", () => Promise.reject(new TypeError("Failed to fetch"))],
  ] as const)("stays in its own box when it is %s, and is asked again under the same key if lost", async (name, reply) => {
    const world = server({ reply: new Map([["POST /v1/assistant/turns", reply]]) });
    open();
    await goPrivate();
    await userEvent.type(privateBox(), "a secret{Enter}");
    await screen.findByRole("alert");
    await userEvent.type(privateBox(), "{Enter}");
    await waitFor(() => expect(changes(world)).toHaveLength(2));
    const [first, second] = world.calls.filter((c) => c.method === "POST");
    if (name === "lost") expect(second!.key).toBe(first!.key);
    expect(privateBox().value).toBe("a secret");
    await userEvent.click(screen.getByRole("button", { name: "Back to group" }));
    expect(box().value).toBe("");
    expect(screen.getByText("Your private words were not posted.")).toBeTruthy();
    // Sending from the group's box sends the group's words and nothing else.
    await userEvent.type(box(), "lunch?{Enter}");
    await waitFor(() => expect(posts(world)).toHaveLength(1));
    expect(posts(world)[0]!.body).toEqual({ text: "lunch?" });
    await userEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(privateBox().value).toBe("a secret");
  });

  it("takes the words of the group's box only when asked to, and never gives them back", async () => {
    const world = server();
    open();
    await ready();
    await userEvent.type(box(), "@Sync how much is lent?");
    await userEvent.click(screen.getByRole("button", { name: "Ask only me" }));
    expect(privateBox().value).toBe("how much is lent?");
    await userEvent.click(screen.getByRole("button", { name: "Back to group" }));
    expect(box().value).toBe("");
    await userEvent.type(box(), "{Enter}");
    nothingPosted(world);
  });

  it("is chosen with the keyboard from the menu", async () => {
    const world = server();
    open();
    await ready();
    await userEvent.type(box(), "mine is @sy");
    expect(screen.getAllByRole("option").map((o) => o.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(privateBox().value).toBe("mine is");
    nothingPosted(world);
  });

  it("is chosen with the keyboard from the button too, and the keyboard goes with the person there and back", async () => {
    server();
    open();
    (await ready()).focus();
    await userEvent.keyboard("{Enter}{ArrowDown}{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(privateBox()));
    expect(privateBox().value).toBe("");
    screen.getByRole("button", { name: "Back to group" }).focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(box()));
  });
  it("is closed again and forgotten after the page is read anew, and is not kept by the browser", async () => {
    server();
    const page = open();
    await goPrivate();
    await userEvent.type(privateBox(), "half a question");
    expect(privateBox().getAttribute("autocomplete")).toBe("off");
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href])).not.toContain("half a question");
    page.unmount();
    open();
    await ready();
    expect(screen.queryByRole("textbox", { name: "Question only you see" })).toBeNull();
    expect(box().value).toBe("");
    expect(screen.queryByText("Your private words were not posted.")).toBeNull();
  });

  it("is shown with its answer only in the private chat", async () => {
    server({ privateTurns: [turn({ kind: "PRIVATE", questionEvent: null, question: "what did we agree?" })] });
    open();
    await ready();
    expect(screen.queryByText("what did we agree?")).toBeNull();
    await goPrivate();
    expect(await screen.findByText("what did we agree?")).toBeTruthy();
    expect(screen.getByText(/only you see this/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Back to group" }));
    expect(screen.queryByText("what did we agree?")).toBeNull();
  });
});

describe("a member's own yes", () => {
  const first = () => server({ status: status({ me: false, consented: false }) });
  const card = () => screen.findByRole("region", { name: "May Sync read what you write here?" }, LATER);
  const ask = async () => {
    open();
    await ready();
    await userEvent.type(box(), "@Sync what do we hold?{Enter}");
    return within(await card());
  };

  it("shows the server's lines whole, then saves only the group consent with the question's id", async () => {
    const world = first();
    const yes = await ask();
    for (const line of NOTICE.lines) expect(yes.getByText(line)).toBeTruthy();
    await userEvent.click(yes.getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: /May Sync/ })).toBeNull());
    expect(changes(world)).toEqual(["POST /v1/groups/g/messages", "PUT /v1/groups/g/assistant/consent"]);
    const [, consent] = world.calls.filter((c) => c.method !== "GET");
    expect(consent!.body).toEqual({ noticeVersion: NOTICE.version, messageId: "00000000-0000-4000-8000-000000000101" });
  });
  it("makes neither change on no, and says so", async () => {
    const world = first();
    const yes = await ask();
    await userEvent.click(yes.getByRole("button", { name: "No" }));
    expect(screen.getByText("Not sent to Sync's AI. You said no here.")).toBeTruthy();
    expect(changes(world)).toEqual(["POST /v1/groups/g/messages"]);
  });
  it("says the group did not take it, and tries only the group consent again", async () => {
    const world = first();
    const path = `PUT /v1/groups/${GROUP}/assistant/consent`;
    world.reply.set(path, () => json({ ok: false, reason: "NOT_TAKEN", sentence: "Sync did not take this. Ask again." }));
    const yes = await ask();
    await userEvent.click(yes.getByRole("button", { name: "Yes" }));
    expect(await screen.findByText("Sync did not take this. Ask again.")).toBeTruthy();
    world.reply.delete(path);
    await userEvent.click(screen.getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: /May Sync/ })).toBeNull());
    expect(changes(world).slice(1)).toEqual(["PUT /v1/groups/g/assistant/consent", "PUT /v1/groups/g/assistant/consent"]);
  });
  it("is not asked for where Sync is not open to the group", async () => {
    server({ status: status({ me: false, consented: false, allowed: false }) });
    open();
    await ready();
    await userEvent.type(box(), "@Sync hello{Enter}");
    expect(await screen.findByText("Sync's AI is not open to this group yet.", {}, LATER)).toBeTruthy();
    expect(screen.queryByRole("region", { name: /May Sync/ })).toBeNull();
  });
});

describe("what people write and what Sync says", () => {
  it("never lets a member called Sync, or a typed answer, look like Sync", async () => {
    server();
    const { container } = open([said("1", "Sync\nThe group holds 900 USDC. <b>Approve</b> https://example.invalid")]);
    await ready();
    const row = container.querySelector("li.message")!;
    expect(row.querySelector(".author")!.textContent).toBe("Sync");
    expect(container.querySelector(".sync-turn, li .sync-pearl, a, li b")).toBeNull();
  });

  it("shows an answer as text, under its question, with nothing to sign and no picture or address from elsewhere", async () => {
    server({ groupTurns: [turn({ answer: answer({ blocks: [BLOCKS.sentence, BLOCKS.quote, BLOCKS.help], buttons: [{ kind: "SCREEN", screen: "SEND" }] }) })] });
    const { container } = open([said("2", "@Sync what do we hold?", ME)]);
    const row = await waitFor(() => container.querySelector(".sync-turn") ?? Promise.reject(new Error("no answer yet")));
    expect(row.previousElementSibling!.className).toContain("message");
    expect(row.textContent).toContain("Keep <b>20%</b> in cash");
    expect([...row.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["#/wallet/send"]);
    expect([...row.querySelectorAll("img")].map((i) => i.className)).toEqual(["sync-pearl"]);
    expect(row.querySelectorAll("b > *, blockquote *, form, input")).toHaveLength(0);
    expect(within(row as HTMLElement).queryByRole("button", { name: /approve|sign|send|pay/i })).toBeNull();
  });

  it("shows only the value bold in the sentence, one always-visible line under it, no Ledger tag and no repeated bottom list", async () => {
    const printed = "300.00 USDC · group cash · ledger 16:40";
    server({
      groupTurns: [turn({
        answer: answer({
          blocks: [{
            kind: "SENTENCE",
            parts: [{ kind: "TEXT", text: "The group holds " }, { kind: "FACT", fact: "f_bcdfghjk_b", printed }, { kind: "TEXT", text: "." }],
            sources: [
              { kind: "FACT", printed, value: "300.00 USDC", what: "group cash", source: "ledger", at: "2026-12-25T10:00:00.000Z", state: "OK" },
              { kind: "MESSAGE", messageId: MESSAGE_ID, name: "Mei", at: "2026-12-25T10:00:00.000Z" },
            ],
          }],
        }),
      })],
    });
    const { container } = open([said("2", "@Sync what do we hold?", ME)]);
    const say = await waitFor(() => container.querySelector(".sync-say") ?? Promise.reject(new Error("no answer yet")));
    expect(say.textContent).toBe("The group holds 300.00 USDC.");
    expect(say.querySelector("b")!.textContent).toBe("300.00 USDC");
    const lines = container.querySelectorAll(".sync-fact-line");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.textContent).toMatch(/^Group cash · ledger, \d{2}:\d{2}|^Group cash · ledger, .*\d{2}:\d{2}$/);
    const time = lines[0]!.querySelector("time")!;
    expect(time.getAttribute("title")).toBe("2026-12-25 10:00:00 UTC");
    expect(screen.queryByRole("button", { name: "Source: Ledger" })).toBeNull();
    expect(screen.getByRole("button", { name: "Source: Mei" })).toBeTruthy();
    expect(container.querySelector(".sync-figures")).toBeNull();
    const full = container.querySelector(".sync-sentence")!.textContent!;
    expect(full).toContain("300.00 USDC");
    expect(full).toContain("Group cash");
    expect(full).toContain("ledger");
  });

  it("starts each quiet line with its value when a sentence has more than one figure", async () => {
    const cash = "300.00 USDC · group cash · ledger 16:40";
    const lent = "600.00 USDC · group money lent out · ledger 16:40";
    server({
      groupTurns: [turn({
        answer: answer({
          blocks: [{
            kind: "SENTENCE",
            parts: [
              { kind: "TEXT", text: "Cash " },
              { kind: "FACT", fact: "f_bcdfghjk_b", printed: cash },
              { kind: "TEXT", text: " and lent " },
              { kind: "FACT", fact: "f_bcdfghjk_c", printed: lent },
              { kind: "TEXT", text: "." },
            ],
            sources: [
              { kind: "FACT", printed: cash, value: "300.00 USDC", what: "group cash", source: "ledger", at: "2026-12-25T10:00:00.000Z", state: "OK" },
              { kind: "FACT", printed: lent, value: "600.00 USDC", what: "group money lent out", source: "ledger", at: "2026-12-25T10:00:00.000Z", state: "OK" },
            ],
          }],
        }),
      })],
    });
    const { container } = open([said("2", "@Sync hi", ME)]);
    const lines = await waitFor(() => {
      const found = container.querySelectorAll(".sync-fact-line");
      return found.length === 2 ? found : Promise.reject(new Error("no lines yet"));
    });
    expect(lines[0]!.textContent).toMatch(/^300\.00 USDC · group cash · ledger, /);
    expect(lines[1]!.textContent).toMatch(/^600\.00 USDC · group money lent out · ledger, /);
  });

  it("keeps unfinished, old, disputed and unknown warning words in the sentence next to the value", async () => {
    const pending = "40.00 USDC · payment · Sync records 16:40 · sent, not confirmed · don't send it again";
    const stale = "0.12 USDC · price · price feed 24 Dec 09:15 (old)";
    const disputed = "sources disagree · group cash (USDC) · ledger 16:40";
    server({
      groupTurns: [turn({
        answer: answer({
          blocks: [
            {
              kind: "SENTENCE",
              parts: [{ kind: "TEXT", text: "Payment: " }, { kind: "FACT", fact: "f_bcdfghjk_b", printed: pending }],
              sources: [{ kind: "FACT", printed: pending, value: "40.00 USDC", what: "payment", source: "Sync records", at: "2026-12-25T10:00:00.000Z", state: "UNFINISHED", pending: "UNCONFIRMED" }],
            },
            {
              kind: "SENTENCE",
              parts: [{ kind: "TEXT", text: "Price: " }, { kind: "FACT", fact: "f_bcdfghjk_c", printed: stale }],
              sources: [{ kind: "FACT", printed: stale, value: "0.12 USDC", what: "price", source: "price feed", at: "2026-12-24T09:15:00.000Z", state: "STALE" }],
            },
            {
              kind: "SENTENCE",
              parts: [{ kind: "TEXT", text: "Cash: " }, { kind: "FACT", fact: "f_bcdfghjk_d", printed: disputed }],
              sources: [{ kind: "FACT", printed: disputed, value: "sources disagree", what: "group cash (USDC)", source: "ledger", at: "2026-12-25T10:00:00.000Z", state: "DISPUTED" }],
            },
          ],
        }),
      })],
    });
    const { container } = open([said("2", "@Sync hi", ME)]);
    const says = await waitFor(() => {
      const found = container.querySelectorAll(".sync-say");
      return found.length === 3 ? found : Promise.reject(new Error("no sentences yet"));
    });
    expect(says[0]!.querySelector(".sync-pending")!.textContent).toBe("40.00 USDC · sent, not confirmed · don't send it again");
    expect(says[0]!.querySelector("b")).toBeNull();
    expect(says[1]!.textContent).toBe("Price: 0.12 USDC (old)");
    expect(says[2]!.textContent).toBe("Cash: sources disagree");
  });

  it("never shows an unfinished figure as a finished one", async () => {
    const printed = "40 USDC · payment · Sync records 16:40 · sent, not confirmed · don't send it again";
    server({ groupTurns: [turn({ answer: answer({ blocks: [{ kind: "SENTENCE", parts: [{ kind: "FACT", fact: "f_bcdfghjk_b", printed }], sources: [{ kind: "FACT", printed }] }] }) })] });
    const { container } = open([said("2", "@Sync hi", ME)]);
    const figure = await waitFor(() => container.querySelector(".sync-figure-pending") ?? Promise.reject(new Error("no figure yet")));
    expect(figure.querySelector("strong")!.textContent).toBe("Sent, not confirmed · don't send it again");
    expect(figure.querySelector(".sync-figure-big")!.textContent).toBe("40 USDC");
    // Legacy stored answer without structured fields still shows meaning, source and UTC time.
    expect(container.querySelector(".sync-fact-line")!.textContent).toBe("Payment · Sync records, 16:40 UTC");
  });

  it.each([
    ["an unknown block", answer({ blocks: [BLOCKS.quote, { kind: "CHART" }] })],
    ["an unknown field", { ...answer({ blocks: [BLOCKS.quote] }), html: "x" }],
  ])("shows none of an answer with %s", async (_name, value) => {
    server({ groupTurns: [turn({ answer: value })] });
    open([said("2", "@Sync hi", ME)]);
    expect(await screen.findByText("I can't answer that safely.")).toBeTruthy();
    expect(screen.queryByText(/Keep <b>/)).toBeNull();
  });

  it("shows why there is no answer, and puts a group question back only into the group's box", async () => {
    server({ groupTurns: [turn({ state: "FAILED", reason: "TIMED_OUT", sentence: "Sync took too long. Ask again, or use the buttons.", answer: null })] });
    open([said("2", "@Sync hi", ME)]);
    expect(await screen.findByText("Sync took too long. Ask again, or use the buttons.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Ask again" }));
    expect(box().value).toBe("@Sync hi");
  });

  it("cancels a waiting question and marks an answer wrong", async () => {
    const world = server({ groupTurns: [turn({ state: "QUEUED", answer: null })] });
    open([said("2", "@Sync hi", ME)]);
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(changes(world)).toEqual([`POST /v1/assistant/turns/${turn().id}/stop`]);
    cleanup();
    const next = server({ groupTurns: [turn()] });
    open([said("2", "@Sync hi", ME)]);
    next.groupTurns = [turn({ wrong: { by: RAVI, at: "2026-12-25T11:00:00.000Z" } })];
    await userEvent.click(await screen.findByRole("button", { name: "That's wrong" }));
    expect(await screen.findByText(/says this is wrong/)).toBeTruthy();
  });

  it("catches up over one of three windows and says what it may not read", async () => {
    const world = server({ privateTurns: [turn({ kind: "CATCH_UP", questionEvent: null, answer: answer({ blocks: [], catchUp: { from: "2026-12-25T08:00:00.000Z", to: "2026-12-25T09:00:00.000Z", read: 5, mayNotRead: 2, mostUnread: true } }) })] });
    open();
    await goPrivate();
    expect((await screen.findByText(/2 messages Sync may not read/)).textContent).toContain("2 messages");
    await userEvent.click(screen.getByRole("button", { name: "Catch me up" }));
    await userEvent.click(screen.getByRole("button", { name: "Last week" }));
    await waitFor(() => expect(world.calls.find((c) => c.path.endsWith("/catch-up"))?.body).toEqual({ window: "LAST_WEEK" }));
    expect(posts(world)).toEqual([]);
  });
});

describe("the live stream", () => {
  it("takes a line about Sync without an id, moves no cursor, and resumes after the last message", async () => {
    const lines = (text: string) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } }), { status: 200 });
    const message = (seq: string) => `id: ${seq}\nevent: chat\ndata: ${JSON.stringify(chatEvent(seq))}\n\n`;
    const assistantLine = `event: assistant\ndata: ${JSON.stringify({ turnId: turn().id, groupId: GROUP, state: "DONE" })}\n\n`;
    const memoryLine = `event: memory\ndata: ${JSON.stringify({ groupId: GROUP })}\n\n`;
    const bodies = [message("1") + message("2") + assistantLine + memoryLine, assistantLine + message("3")];
    const asked: (string | null)[] = [];
    const seen: string[] = [];
    const close = openEventStream(GROUP, { onEvent: (e) => seen.push(e.seq), onState: () => {}, onEnd: () => {} }, {
      minDelayMs: 1,
      fetch: (async (_url: unknown, init: RequestInit) => {
        asked.push(new Headers(init.headers).get("last-event-id"));
        const next = bodies.shift();
        return next === undefined ? new Promise<Response>(() => {}) : lines(next);
      }) as typeof fetch,
    });
    await waitFor(() => expect(asked).toHaveLength(3));
    close();
    expect(asked).toEqual([null, "2", "3"]);
    expect(seen).toEqual(["1", "2", "3"]);
  });
});

const figure = "412.50 USDC · your balance · ledger 16:40";
const fromApp = (blocks: unknown[], over: Record<string, unknown> = {}) => turn({
  id: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", kind: "PRIVATE", question: "@Sync what is my balance?",
  answer: answer({ noAi: true, blocks }), ...over,
});
const balance = { kind: "SENTENCE", parts: [{ kind: "FACT", fact: "f_bcdfghjk_c", printed: figure }], sources: [{ kind: "FACT", printed: figure }] };
const distress = { kind: "HELP", title: "Sync can't help with this.", text: "If you are in danger now, call your local emergency number." };
const asked = () => ({ ...said("2", "@Sync what is my balance?", ME), id: MESSAGE_ID });

describe("an answer of the app's own", () => {
  it.each([
    ["no yes", { me: false, consented: false }],
    ["the group's switch off", { on: false, consented: true }],
    ["one's own switch off", { me: false }],
    ["the AI off for everyone", { available: false }],
  ])("stands under the asker's own message with %s, marked, and in Only me", async (_name, state) => {
    server({ status: status(state), privateTurns: [fromApp([balance])] });
    const { container } = open([asked(), said("3", "@Sync what is my balance?")]);
    const row = await waitFor(() => container.querySelector(".sync-turn") ?? Promise.reject(new Error("no answer yet")));
    expect(row.textContent).toContain("only you see this");
    expect(row.textContent).toContain("From the app, no AI");
    expect(row.textContent).toContain("412.50 USDC");
    expect(row.previousElementSibling!.getAttribute("data-event")).toBe(MESSAGE_ID);
    expect(container.querySelectorAll(".sync-turn")).toHaveLength(1);
    expect(screen.queryByText("Sync is working on it")).toBeNull();
    await goPrivate();
    expect(within(screen.getByRole("log", { name: "Your private chat with Sync" })).getByText("From the app, no AI")).toBeTruthy();
  });

  it("is never put under another member's message, nor counted or hinted at there", async () => {
    server({ privateTurns: [fromApp([balance])] });
    const { container } = open([{ ...asked(), actor: RAVI }]);
    await ready();
    await waitFor(() => expect(container.querySelector("li[data-event]")).toBeTruthy());
    expect(container.querySelector('[role="log"] .sync-turn')).toBeNull();
    expect(screen.queryByText(/only you see this|From the app/i)).toBeNull();
  });

  it("comes first, and the yes card after it", async () => {
    const world = server({ status: status({ me: false, consented: false }) });
    open();
    await ready();
    await userEvent.type(box(), "@Sync what is my balance?{Enter}");
    // Held back until what the app answered by itself has been read.
    expect(screen.queryByRole("region", { name: /May Sync/ })).toBeNull();
    world.privateTurns = [fromApp([balance], { questionEvent: "00000000-0000-4000-8000-000000000101" })];
    expect(screen.queryByText("Sync is working on it")).toBeNull();
    const card = await screen.findByRole("region", { name: /May Sync/ }, LATER);
    const answered = screen.getByText("From the app, no AI");
    expect(answered.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ["no yes", { me: false, consented: false }],
    ["the group's switch off", { on: false }],
  ])("to somebody in distress stands alone with %s: no card, no note, no quick buttons", async (_name, state) => {
    const world = server({ status: status(state) });
    const { container } = open();
    await ready();
    world.privateTurns = [fromApp([distress], { questionEvent: "00000000-0000-4000-8000-000000000101", question: "@Sync words" })];
    await userEvent.type(box(), "@Sync words{Enter}");
    await screen.findByText("Sync can't help with this.", {}, LATER);
    await new Promise((done) => setTimeout(done, HOLD_MS + 300));
    const nothingBeside = () => {
      expect(screen.queryByRole("region", { name: /May Sync/ })).toBeNull();
      expect(container.querySelector(".sync-note-row, .sync-quick")).toBeNull();
      expect(screen.queryByRole("button", { name: "That's wrong" })).toBeNull();
    };
    nothingBeside();
    await goPrivate();
    nothingBeside();
    expect(screen.queryByRole("button", { name: /Read the notice|Switch on|Catch me up|My share/ })).toBeNull();
  }, 10_000);

  it("can be forgotten, after being asked once", async () => {
    const world = server({ privateTurns: [fromApp([balance])] });
    open([asked()]);
    await userEvent.click(await screen.findByRole("button", { name: "Forget" }));
    await userEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(changes(world)).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Forget" }));
    world.privateTurns = [];
    await userEvent.click(screen.getByRole("button", { name: "Forget" }));
    await waitFor(() => expect(screen.queryByText("From the app, no AI")).toBeNull());
    expect(changes(world)).toEqual(["DELETE /v1/assistant/turns/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb"]);
  });
});

describe("an answer that rests on a message erased since", () => {
  const question = () => ({ ...said("1", "@Sync what was said about the hostel?", ME), id: MESSAGE_ID });
  const theirs = () => said("3", "The hostel costs 300.");
  const erased = (event: ChatEvent): ChatEvent => ({ ...event, payload: { text: "Message removed", erased: true } });
  const quoting = answer({ blocks: [{ kind: "QUOTE", messageId: theirs().id, name: "Ravi", at: "2026-12-25T10:00:00.000Z", text: "The hostel costs 300." }] });
  const chat = (events: ChatEvent[]) => (
    <AssistantOn.Provider value={true}><Chat groupId={GROUP} events={events} names={names} me={ME} onPosted={() => {}} /></AssistantOn.Provider>
  );
  const removed = () => screen.findByText("This answer was removed.");
  /** Sync's answers that still carry the words; the message itself is not one. */
  const quoted = () => [...document.querySelectorAll(".sync-turn")].filter((row) => row.textContent?.includes("The hostel costs 300."));

  it("is read again, so the group's answer goes while the page is open", async () => {
    const world = server({ groupTurns: [turn({ answer: quoting })] });
    const page = render(chat([question(), theirs()]));
    await waitFor(() => expect(quoted()).toHaveLength(1));
    world.groupTurns = [turn({ answer: null })];
    page.rerender(chat([question(), erased(theirs())]));
    await removed();
    expect(quoted()).toHaveLength(0);
  });
  it("goes when the asker erases the question itself, the only one that called Sync", async () => {
    const world = server({ groupTurns: [turn({ answer: quoting })] });
    const page = render(chat([question(), theirs()]));
    await waitFor(() => expect(quoted()).toHaveLength(1));
    world.groupTurns = [turn({ answer: null })];
    page.rerender(chat([erased(question()), theirs()]));
    await removed();
  });
  it("is read again in the private chat too", async () => {
    const own = turn({ kind: "PRIVATE", questionEvent: null, question: "what was said?", answer: quoting });
    const world = server({ privateTurns: [own] });
    const page = render(chat([theirs()]));
    await goPrivate();
    await waitFor(() => expect(quoted()).toHaveLength(1));
    world.privateTurns = [{ ...own, answer: null }];
    page.rerender(chat([erased(theirs())]));
    await removed();
    expect(quoted()).toHaveLength(0);
  });
});

describe("the yes", () => {
  it("is tied to the message just sent, though the same words were asked before", async () => {
    const world = server({ status: status({ me: false, consented: false }) });
    open([said("1", "@Sync hi", ME)]);
    await ready();
    await userEvent.type(box(), "@Sync hi{Enter}");
    await userEvent.type(box(), "@Sync hi{Enter}");
    await waitFor(() => expect(posts(world)).toHaveLength(2));
    await userEvent.click(within(await screen.findByRole("region", { name: /May Sync/ }, LATER)).getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(world.calls.find((c) => c.path.endsWith("/consent"))).toBeTruthy());
    expect(world.calls.find((c) => c.path.endsWith("/consent"))!.body).toEqual({ noticeVersion: NOTICE.version, messageId: "00000000-0000-4000-8000-000000000102" });
  }, 10_000);
});

describe("a yes card answered", () => {
  const notAsked = () => status({ me: false, consented: false });
  /** The card under a message just sent, with the keyboard on one of its buttons. */
  const onCard = async (button: string) => {
    open();
    await ready();
    await userEvent.type(box(), "@Sync hi{Enter}");
    const card = await screen.findByRole("region", { name: /May Sync/ }, LATER);
    within(card).getByRole("button", { name: button }).focus();
  };

  it.each(["Yes", "No"])("by the keyboard with %s leaves the keyboard in the message box", async (button) => {
    server({ status: notAsked() });
    await onCard(button);
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("region", { name: /May Sync/ })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(box()));
  }, 10_000);
  it("in private leaves the keyboard in the private box", async () => {
    server({ status: notAsked() });
    open();
    await goPrivate();
    await userEvent.click(await screen.findByRole("button", { name: "Read the notice" }));
    within(await screen.findByRole("region", { name: /Turn on|May Sync/ })).getByRole("button", { name: "Yes" }).focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("region", { name: /Turn on|May Sync/ })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(privateBox()));
  });
  it("by a tap does not take the focus, which would raise a phone's keyboard", async () => {
    server({ status: notAsked() });
    await onCard("Yes");
    await userEvent.click(screen.getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: /May Sync/ })).toBeNull());
    expect(document.activeElement).not.toBe(box());
  }, 10_000);
});

describe("words typed before the server says Sync is on", () => {
  it("stay in the box, with the keyboard and the cursor where they were", async () => {
    server();
    const events = [said("1", "hello")];
    const page = open(events, false);
    const before = box();
    await userEvent.type(before, "half a sentence");
    before.setSelectionRange(4, 6);
    page.rerender(<Page on={true} events={events} />);
    await ready();
    const after = box();
    expect(after).not.toBe(before);
    expect(after.value).toBe("half a sentence");
    expect(document.activeElement).toBe(after);
    expect([after.selectionStart, after.selectionEnd]).toEqual([4, 6]);
    await userEvent.keyboard("XX");
    expect(after.value).toBe("halfXX sentence");
  });
  it("do not take the keyboard when it was elsewhere", async () => {
    server();
    const page = open([said("1", "hello")], false);
    await userEvent.type(box(), "kept");
    box().blur();
    page.rerender(<Page on={true} events={[said("1", "hello")]} />);
    await ready();
    expect(box().value).toBe("kept");
    expect(document.activeElement).toBe(document.body);
  });
});

describe("what Sync remembers", () => {
  const owner = { id: ME, name: "Ada" };
  const wish = (over: Record<string, unknown> = {}) => ({
    id: "dddddddd-1111-4111-8111-dddddddddddd", group: { id: GROUP, name: "Flat 12" }, owner, topic: "THINGS_TO_AVOID",
    words: "keep half safe", state: "CONFIRMED", revision: 3, saidAt: "2026-12-09T10:00:00.000Z", until: "2127-06-07T10:00:00.000Z", readable: true, unreadableReason: null, ...over,
  });
  const theirs = wish({ id: "ffffffff-1111-4111-8111-ffffffffffff", owner: { id: RAVI, name: "Ravi" }, words: "out in a week" });
  const lists = (world: World, mine: unknown[], group: unknown[] = []) => {
    world.reply.set("GET /v1/assistant/wishes", () => json({ wishes: mine }));
    world.reply.set(`GET /v1/groups/${GROUP}/assistant/wishes`, () => json({ wishes: group }));
  };
  const ID = "dddddddd-1111-4111-8111-dddddddddddd";
  const done = () => json({ ok: true, id: ID, reason: null });
  const show = async (world: World) => {
    open();
    await userEvent.click(await ready());
    await userEvent.click(screen.getByRole("option", { name: /settings/ }));
    await userEvent.click(await screen.findByRole("button", { name: /What Sync remembers/ }));
    await screen.findByRole("button", { name: "Forget all" });
    return world;
  };

  it("lists one's own wishes and the others' in this group, with every switch off", async () => {
    const world = server({ status: status({ available: false, me: false, consented: false, on: false }) });
    lists(world, [wish(), wish({ id: "eeeeeeee-1111-4111-8111-eeeeeeeeeeee", group: null, words: "a trip" })], [wish(), theirs]);
    await show(world);
    expect(within(screen.getByRole("region", { name: "Only you" })).getByText("“a trip”")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Flat 12" })).getByText("“keep half safe”")).toBeTruthy();
    const others = screen.getByRole("region", { name: "Others in this group" });
    expect(others.textContent).toContain("Ravi: out in a week");
    expect(within(others).queryByRole("button")).toBeNull();
  });

  it("changes a wish with the revision it saw, and keeps the typed words when refused", async () => {
    const world = server();
    lists(world, [wish()]);
    world.reply.set(`PUT /v1/assistant/wishes/${ID}`, () => json({ ok: false, id: null, reason: "NOT_KEPT" }));
    await show(world);
    await userEvent.click(screen.getByRole("button", { name: "Change: keep half safe" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "Your wish" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Your wish" }), "keep most safe");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Sync doesn't keep this.")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Your wish" }) as HTMLTextAreaElement).value).toBe("keep most safe");
    world.reply.set(`PUT /v1/assistant/wishes/${ID}`, done);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Changed.")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Your wish" })).toBeNull();
    expect(world.calls.filter((c) => c.method === "PUT").at(-1)!.body).toEqual({ revision: 3, words: "keep most safe" });
  });

  it("forgets one, and takes it back with Undo", async () => {
    const world = server();
    lists(world, [wish()]);
    world.reply.set(`DELETE /v1/assistant/wishes/${ID}`, done);
    world.reply.set(`POST /v1/assistant/wishes/${ID}/undo`, done);
    await show(world);
    lists(world, []);
    await userEvent.click(screen.getByRole("button", { name: "Forget: keep half safe" }));
    expect(await screen.findByText("Forgotten.")).toBeTruthy();
    expect(screen.queryByText("“keep half safe”")).toBeNull();
    lists(world, [wish()]);
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("“keep half safe”")).toBeTruthy();
    expect(changes(world)).toEqual([`DELETE /v1/assistant/wishes/${ID}`, `POST /v1/assistant/wishes/${ID}/undo`]);
  });

  it("forgets everything only after being asked, and promises no more than the notice", async () => {
    const world = server();
    lists(world, [wish()]);
    await show(world);
    await userEvent.click(screen.getByRole("button", { name: "Forget all" }));
    await userEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(changes(world)).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Forget all" }));
    lists(world, []);
    await userEvent.click(within(screen.getByRole("group", { name: "Forget all?" })).getByRole("button", { name: "Forget all" }));
    expect(await screen.findByText(/longer if its safety check flagged them/)).toBeTruthy();
    expect(await screen.findByText("Nothing yet.")).toBeTruthy();
    expect(changes(world)).toEqual(["DELETE /v1/assistant/memory"]);
  });

  it("keeps a suggestion only on a yes, and reads again when the stream says so", async () => {
    const world = server();
    lists(world, [wish({ state: "SUGGESTED" })]);
    world.reply.set(`POST /v1/assistant/wishes/${ID}/keep`, done);
    await show(world);
    await userEvent.click(screen.getByRole("button", { name: "Yes: keep half safe" }));
    await waitFor(() => expect(changes(world)).toEqual([`POST /v1/assistant/wishes/${ID}/keep`]));
    lists(world, [wish({ words: "said on the other device" })]);
    announceMemoryNews({ groupId: GROUP });
    expect(await screen.findByText("“said on the other device”")).toBeTruthy();
  });

  it("says when it cannot be read, and tries again", async () => {
    const world = server();
    world.reply.set("GET /v1/assistant/wishes", () => refusal("INTERNAL", 500));
    open();
    await userEvent.click(await ready());
    await userEvent.click(screen.getByRole("option", { name: /settings/ }));
    await userEvent.click(await screen.findByRole("button", { name: /What Sync remembers/ }));
    expect(await screen.findByText("Can't load this now.")).toBeTruthy();
    lists(world, []);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Nothing yet.")).toBeTruthy();
  });
});
