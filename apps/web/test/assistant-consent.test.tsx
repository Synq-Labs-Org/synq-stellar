// @vitest-environment jsdom
/** LOCAL_UNIT. Separate group and own-switch notices, consentedOlder, all unreadableReason states, and refused answers. */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantWish, ChatEvent } from "@sync-stellar/schemas";
import { announceAssistantNews, AssistantOn, readAnswer } from "../src/lib/assistant.ts";
import { Chat } from "../src/views/Chat.tsx";
import { Answer } from "../src/views/assistant/Answer.tsx";
import { Memory } from "../src/views/assistant/Memory.tsx";
import { Settings } from "../src/views/assistant/Settings.tsx";
import { HOLD_MS } from "../src/views/assistant/useSync.tsx";
import { YesCard } from "../src/views/assistant/YesCard.tsx";
import { chatEventFor } from "./app-fixtures.ts";
import { answer, MESSAGE_ID, turn } from "./assistant-fixtures.ts";
import { chatEvent, GROUP, json, refusal } from "./helpers.ts";

const ME = "cccccccc-1111-4111-8111-cccccccccccc";
const RAVI = "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb";
const LATER = { timeout: HOLD_MS + 2000 };
const names = (id: string): string => (id === ME ? "Ada" : id === RAVI ? "Ravi" : "a member");
const said = (seq: string, text: string, actor = RAVI): ChatEvent => ({ ...chatEventFor(seq, { text }), actor });

const OLD_GROUP_NOTICE = {
  version: 1,
  lines: [
    "Group reads your messages.",
    "Only from now on.",
  ],
};
const GROUP_NOTICE = {
  version: 2,
  lines: [
    "Group reads your messages.",
    "Only from now on.",
    "Also your group wishes.",
    "Names go with messages.",
    "Sent to an outside AI service for up to 30 days.",
    "No advice and no moving money.",
  ],
};
const OWN_NOTICE = {
  version: 1,
  lines: [
    "Ask Sync questions only you see.",
    "Reads your own wishes.",
    "This gives no group a yes.",
    "Sent to an outside AI service.",
    "Turn off at any time.",
  ],
};
const OWN_NOTICE_NEW = {
  version: 2,
  lines: [
    "Ask Sync questions only you see.",
    "Reads your own wishes.",
    "Updated own switch line.",
    "Sent to an outside AI service.",
    "Turn off at any time.",
  ],
};

type OwnSwitch = "ON" | "OFF" | "UNSET";
interface StatusFixture {
  available: boolean;
  reason: string | null;
  sentence: string | null;
  me: { on: boolean; switch: OwnSwitch };
  group: { allowed: boolean; on: boolean; consented: boolean; consentedOlder: boolean; newLines: string[] };
  notice: { version: number; lines: string[] };
  ownNotice: { version: number; lines: string[] };
}
const makeStatus = (over: {
  available?: boolean;
  own?: OwnSwitch;
  allowed?: boolean;
  on?: boolean;
  consented?: boolean;
  consentedOlder?: boolean;
  newLines?: string[];
  notice?: { version: number; lines: string[] };
  ownNotice?: { version: number; lines: string[] };
} = {}): StatusFixture => {
  const own = over.own ?? "ON";
  return {
    available: over.available ?? true,
    reason: over.available === false ? "AI_OFF" : null,
    sentence: over.available === false ? "Sync's AI is off. Everything else works." : null,
    me: { on: own === "ON", switch: own },
    group: {
      allowed: over.allowed ?? true,
      on: over.on ?? true,
      consented: over.consented ?? true,
      consentedOlder: over.consentedOlder ?? false,
      newLines: over.newLines ?? [],
    },
    notice: over.notice ?? GROUP_NOTICE,
    ownNotice: over.ownNotice ?? OWN_NOTICE,
  };
};

interface Call { method: string; path: string; body: Record<string, unknown> | null }
function server(status: StatusFixture, reply = new Map<string, () => Response | Promise<Response>>()) {
  const world = { status, reply, calls: [] as Call[], groupTurns: [] as unknown[], privateTurns: [] as unknown[] };
  let seq = 100;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const path = url.split("?")[0]!;
    world.calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : null });
    const special = world.reply.get(`${method} ${path}`);
    if (special) return special();
    if (path.endsWith("/messages")) return json({ ...chatEvent(String(++seq), "MESSAGE", JSON.parse(String(init.body))), actor: ME });
    if (method === "GET" && path === `/v1/groups/${GROUP}/assistant`) return json(world.status);
    if (path === `/v1/groups/${GROUP}/assistant/turns`) return json({ turns: world.groupTurns });
    if (method === "GET" && path === "/v1/assistant/turns") return json({ turns: world.privateTurns });
    if (method === "GET" && path.endsWith("/wishes")) return json({ wishes: [] });
    return json({ ok: true, reason: null, sentence: null });
  }));
  return world;
}

function Page({ events = [said("1", "hello")] }: { events?: readonly ChatEvent[] }) {
  const [list, setList] = useState(events);
  return (
    <AssistantOn.Provider value={true}>
      <Chat groupId={GROUP} events={list} names={names} me={ME} onPosted={(event) => setList((all) => [...all, event])} />
    </AssistantOn.Provider>
  );
}
const openSettings = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Ask Sync" }));
  await userEvent.click(screen.getByRole("option", { name: /settings/ }));
  return screen.findByRole("dialog", { name: "Sync" });
};
const box = () => screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the yes card", () => {
  it("renders all server lines whatever their count and never prints a version label", () => {
    const seven = ["Alpha.", "Beta.", "Gamma.", "Delta.", "Epsilon.", "Zeta.", "Eta."];
    const { container } = render(<YesCard lines={seven} onYes={() => {}} onNo={() => {}} />);
    for (const line of seven) expect(screen.getByText(line)).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(7);
    expect(container.textContent).not.toMatch(/\bv\d+\b|version/i);
  });

  it("shows the changed text once with New marks when consentedOlder is true, or unmarked when newLines do not match", () => {
    const { rerender, container } = render(
      <YesCard lines={GROUP_NOTICE.lines} changed newLines={["Also your group wishes.", "Sent to an outside AI service for up to 30 days."]} onYes={() => {}} onNo={() => {}} />,
    );
    expect(screen.getByRole("status").textContent).toMatch(/text has changed since your yes/i);
    expect(screen.getByRole("status").textContent).toMatch(/reads nothing of yours until you agree again/i);
    expect(screen.queryByRole("alert")).toBeNull();
    // Single list, no duplicate "What is new" box, and one calm mark (no varied icons).
    expect(screen.queryByLabelText("New in this text")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(GROUP_NOTICE.lines.length);
    expect(container.querySelectorAll("li svg")).toHaveLength(0);
    expect(container.querySelectorAll("li .sync-dot")).toHaveLength(GROUP_NOTICE.lines.length);
    expect(screen.getAllByText("New")).toHaveLength(2);
    for (const line of GROUP_NOTICE.lines) expect(screen.getByText(line)).toBeTruthy();

    // If any line in newLines is not in lines, show the full text without marks rather than hiding anything.
    rerender(<YesCard lines={GROUP_NOTICE.lines} changed newLines={["Also your group wishes.", "Not in the full text."]} onYes={() => {}} onNo={() => {}} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(GROUP_NOTICE.lines.length);
    expect(screen.queryAllByText("New")).toHaveLength(0);
    for (const line of GROUP_NOTICE.lines) expect(screen.getByText(line)).toBeTruthy();
  });

  it("hides the Yes button when notice lines are missing or loading", () => {
    const { rerender } = render(<YesCard lines={[]} loading onYes={() => {}} onNo={() => {}} />);
    expect(screen.getByRole("status").textContent).toMatch(/reading/i);
    expect(screen.queryByRole("button", { name: "Yes" })).toBeNull();

    rerender(<YesCard lines={[]} onYes={() => {}} onNo={() => {}} />);
    expect(screen.getByRole("status").textContent).toMatch(/could not be read/i);
    expect(screen.queryByRole("button", { name: "Yes" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });

  it("shows the new lines and requires agreeing again when the notice version changes while open", async () => {
    const world = server(makeStatus({ own: "UNSET", consented: false, notice: OLD_GROUP_NOTICE }));
    render(<Page />);
    await screen.findByRole("button", { name: "Ask Sync" });
    await userEvent.type(box(), "@Sync hi{Enter}");
    const card = within(await screen.findByRole("region", { name: "May Sync read what you write here?" }, LATER));
    expect(card.getByText("Group reads your messages.")).toBeTruthy();
    expect(card.queryByText("No advice and no moving money.")).toBeNull();

    world.status = makeStatus({ own: "UNSET", consented: false, notice: GROUP_NOTICE });
    announceAssistantNews({ turnId: turn().id, groupId: GROUP, state: "DONE" });
    expect(await card.findByText("No advice and no moving money.")).toBeTruthy();
    expect(card.getByRole("status").textContent).toMatch(/text has changed/i);
    expect(card.getAllByText("New")).toHaveLength(4);
    expect(card.getAllByRole("listitem")).toHaveLength(GROUP_NOTICE.lines.length);

    await userEvent.click(card.getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(world.calls.find((c) => c.path.endsWith("/consent"))).toBeTruthy());
    expect(world.calls.find((c) => c.path.endsWith("/consent"))!.body).toMatchObject({ noticeVersion: 2 });
  });

  it("re-reads own notice on NOT_TAKEN and never resends automatically", async () => {
    const world = server(makeStatus({ own: "UNSET", consented: false }));
    world.reply.set("PUT /v1/assistant/me", () => json({ ok: false, reason: "NOT_TAKEN", sentence: "Sync did not take this. Ask again." }));
    render(<Page />);
    await openSettings();
    await userEvent.click(within(screen.getByRole("group", { name: "My own switch" })).getByRole("button", { name: "On" }));
    const card = within(await screen.findByRole("region", { name: "Turn on your own switch for Sync?" }));
    // Shows ownNotice lines, never group notice lines.
    for (const line of OWN_NOTICE.lines) expect(card.getByText(line)).toBeTruthy();
    expect(card.queryByText("Group reads your messages.")).toBeNull();

    world.status = makeStatus({ own: "UNSET", consented: false, ownNotice: OWN_NOTICE_NEW });
    await userEvent.click(card.getByRole("button", { name: "Yes" }));
    expect(await card.findByText("Updated own switch line.")).toBeTruthy();
    expect(card.getByRole("status").textContent).toMatch(/text has changed/i);
    expect(card.getAllByRole("listitem")).toHaveLength(OWN_NOTICE_NEW.lines.length);
    // Must not resend automatically.
    expect(world.calls.filter((c) => c.method === "PUT" && c.path === "/v1/assistant/me")).toHaveLength(1);
  });
});

describe("one press does one thing: switch x group yes x purpose", () => {
  const openPrivate = async () => {
    await userEvent.click(await screen.findByRole("button", { name: "Ask Sync" }));
    await userEvent.click(screen.getByRole("option", { name: /only me/ }));
  };
  const writes = (world: { calls: Call[] }) => world.calls.filter((c) => c.method !== "GET").map((c) => ({ method: c.method, path: c.path.replace(GROUP, "g"), body: c.body }));
  const consentReq = { method: "PUT", path: "/v1/groups/g/assistant/consent", body: { noticeVersion: 2, messageId: null } };
  const ownReq = { method: "PUT", path: "/v1/assistant/me", body: { on: true, noticeVersion: 1 } };
  const ownOffReply = () => json({ ok: false, reason: "OWN_SWITCH_OFF", sentence: "Your own switch for Sync is off, so nothing you write is read. Switch it on." });

  const cases: readonly {
    own: OwnSwitch;
    consented: boolean;
    purpose: "group" | "private" | "own switch";
    expected: readonly { method: string; path: string; body: Record<string, unknown> | null }[];
    title?: string;
    note?: RegExp;
    lines?: readonly string[];
    absentLine?: string;
  }[] = [
    // Group purpose uses notice.version (2) and shows only group notice lines.
    { own: "ON", consented: false, purpose: "group", title: "May Sync read what you write here?", lines: GROUP_NOTICE.lines, absentLine: OWN_NOTICE.lines[0]!, expected: [consentReq] },
    { own: "OFF", consented: false, purpose: "group", title: "May Sync read what you write here?", lines: GROUP_NOTICE.lines, absentLine: OWN_NOTICE.lines[0]!, expected: [consentReq] },
    { own: "UNSET", consented: false, purpose: "group", title: "May Sync read what you write here?", lines: GROUP_NOTICE.lines, absentLine: OWN_NOTICE.lines[0]!, expected: [consentReq] },
    { own: "ON", consented: true, purpose: "group", expected: [] },
    { own: "OFF", consented: true, purpose: "group", expected: [] },
    { own: "UNSET", consented: true, purpose: "group", expected: [] },
    // Own switch purpose uses ownNotice.version (1) and shows only ownNotice lines.
    { own: "OFF", consented: false, purpose: "own switch", title: "Turn on your own switch for Sync?", note: /opens private questions and gives no group a yes/i, lines: OWN_NOTICE.lines, absentLine: GROUP_NOTICE.lines[0]!, expected: [ownReq] },
    { own: "OFF", consented: true, purpose: "own switch", title: "Turn on your own switch for Sync?", note: /opens private questions and gives no group a yes/i, lines: OWN_NOTICE.lines, absentLine: GROUP_NOTICE.lines[0]!, expected: [ownReq] },
    { own: "UNSET", consented: false, purpose: "own switch", title: "Turn on your own switch for Sync?", note: /opens private questions and gives no group a yes/i, lines: OWN_NOTICE.lines, absentLine: GROUP_NOTICE.lines[0]!, expected: [ownReq] },
    { own: "UNSET", consented: true, purpose: "own switch", title: "Turn on your own switch for Sync?", note: /opens private questions and gives no group a yes/i, lines: OWN_NOTICE.lines, absentLine: GROUP_NOTICE.lines[0]!, expected: [ownReq] },
    { own: "ON", consented: false, purpose: "own switch", expected: [] },
    { own: "ON", consented: true, purpose: "own switch", expected: [] },
    // Private pane: own-switch card uses ownNotice.version (1); group card uses notice.version (2).
    { own: "OFF", consented: false, purpose: "private", title: "Turn on your own switch for Sync?", note: /opens private questions and gives no group a yes/i, lines: OWN_NOTICE.lines, absentLine: GROUP_NOTICE.lines[0]!, expected: [ownReq] },
    { own: "OFF", consented: true, purpose: "private", expected: [ownReq] },
    { own: "UNSET", consented: false, purpose: "private", title: "Turn on your own switch for Sync?", note: /opens private questions and gives no group a yes/i, lines: OWN_NOTICE.lines, absentLine: GROUP_NOTICE.lines[0]!, expected: [ownReq] },
    { own: "UNSET", consented: true, purpose: "private", title: "Turn on your own switch for Sync?", note: /opens private questions and gives no group a yes/i, lines: OWN_NOTICE.lines, absentLine: GROUP_NOTICE.lines[0]!, expected: [ownReq] },
    { own: "ON", consented: false, purpose: "private", title: "May Sync read what you write here?", lines: GROUP_NOTICE.lines, absentLine: OWN_NOTICE.lines[0]!, expected: [consentReq] },
    { own: "ON", consented: true, purpose: "private", expected: [] },
  ];

  it.each(cases)("$purpose with switch=$own and groupYes=$consented sends exact requests", async ({ own, consented, purpose, expected, title, note, lines, absentLine }) => {
    const reply = new Map<string, () => Response | Promise<Response>>();
    if (own === "OFF" && purpose === "group" && !consented) reply.set(`PUT /v1/groups/${GROUP}/assistant/consent`, ownOffReply);
    const world = server(makeStatus({ own, consented }), reply);
    render(<Page />);

    if (purpose === "group") {
      await openSettings();
      await userEvent.click(within(screen.getByRole("group", { name: "Read my words" })).getByRole("button", { name: "Yes" }));
    } else if (purpose === "own switch") {
      await openSettings();
      await userEvent.click(within(screen.getByRole("group", { name: "My own switch" })).getByRole("button", { name: "On" }));
    } else {
      await openPrivate();
      if (own === "ON" && consented) {
        expect(screen.queryByRole("button", { name: /Read the notice|Turn on my switch/ })).toBeNull();
      } else if (own === "OFF" && consented) {
        await userEvent.click(await screen.findByRole("button", { name: "Turn on my switch" }));
      } else {
        await userEvent.click(await screen.findByRole("button", { name: "Read the notice" }));
      }
    }

    if (title) {
      const card = within(await screen.findByRole("region", { name: title }));
      if (lines) for (const line of lines) expect(card.getByText(line)).toBeTruthy();
      if (absentLine) expect(card.queryByText(absentLine)).toBeNull();
      if (note) expect(card.getByText(note)).toBeTruthy();
      await userEvent.click(card.getByRole("button", { name: "Yes" }));
      await waitFor(() => expect(writes(world)).toHaveLength(expected.length));
    } else if (expected.length > 0) {
      await waitFor(() => expect(writes(world)).toHaveLength(expected.length));
    }
    expect(writes(world)).toEqual(expected);
  });
});

describe("the three states of a person's own switch in Settings", () => {
  const base = {
    consented: true, groupOn: true, allowed: true, notice: GROUP_NOTICE, ownNotice: OWN_NOTICE, busy: false, error: null, asking: false, yesKind: "group" as const,
    onClose: () => {}, onRead: () => {}, onGroup: () => {}, onOwnSwitch: () => {}, onTurnOnOwnSwitch: () => {}, onRetryStatus: () => {},
    onYes: () => {}, onNo: () => {}, memory: { count: 0, panel: null },
  };

  it("shows ON, UNSET, and OFF truthfully with plain words for groups and private questions", () => {
    const { rerender } = render(<Settings {...base} ownSwitch="ON" />);
    const group = () => within(screen.getByRole("group", { name: "My own switch" }));
    expect(group().getByRole("button", { name: "On" }).getAttribute("aria-pressed")).toBe("true");
    expect(group().getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText(/Group yes applies\. Private questions work\./)).toBeTruthy();

    rerender(<Settings {...base} ownSwitch="UNSET" />);
    expect(group().getByRole("button", { name: "On" }).getAttribute("aria-pressed")).toBe("false");
    expect(group().getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText(/Not set/)).toBeTruthy();
    expect(screen.getByText(/Private questions need this on\./)).toBeTruthy();

    rerender(<Settings {...base} ownSwitch="OFF" />);
    expect(group().getByRole("button", { name: "On" }).getAttribute("aria-pressed")).toBe("false");
    expect(group().getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(/Nothing of yours goes to Sync in any group or in private\./)).toBeTruthy();
  });

  it("never shows unknown/offline as on or off, while keeping Off always clickable", async () => {
    const onOwnSwitch = vi.fn();
    render(<Settings {...base} onOwnSwitch={onOwnSwitch} ownSwitch="UNKNOWN" consented={null} groupOn={null} allowed={null} statusState="offline" ownNotice={{ version: 1, lines: [] }} />);
    const own = within(screen.getByRole("group", { name: "My own switch" }));
    expect(own.getByRole("button", { name: "On" }).getAttribute("aria-pressed")).toBe("false");
    expect((own.getByRole("button", { name: "On" }) as HTMLButtonElement).disabled).toBe(true);
    expect(own.getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe("false");
    expect((own.getByRole("button", { name: "Off" }) as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(own.getByRole("button", { name: "Off" }));
    expect(onOwnSwitch).toHaveBeenCalledWith(false);

    for (const label of ["Read my words", "Sync in this group"]) {
      for (const button of within(screen.getByRole("group", { name: label })).getAllByRole("button")) {
        expect(button.getAttribute("aria-pressed")).toBe("false");
        expect((button as HTMLButtonElement).disabled).toBe(true);
      }
    }
    expect(screen.getByRole("status").textContent).toMatch(/offline/i);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("shows consentedOlder from the server with changed-text note and newLines", async () => {
    const world = server(makeStatus({ own: "UNSET", consented: false, consentedOlder: true, newLines: ["Also your group wishes."] }));
    render(<Page />);
    await openSettings();
    const read = within(screen.getByRole("group", { name: "Read my words" }));
    expect(read.getByRole("button", { name: "Yes" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText(/text has changed since your yes/i).closest("[role=status]")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Read what's new" }));
    const card = within(await screen.findByRole("region", { name: "May Sync read what you write here?" }));
    expect(card.getByText("Also your group wishes.")).toBeTruthy();
    expect(card.getAllByText("New")).toHaveLength(1);
    expect(card.getAllByRole("listitem")).toHaveLength(GROUP_NOTICE.lines.length);
    expect(world.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  it("turns off immediately without confirmation, and says it is still on when the request fails", async () => {
    const world = server(makeStatus({ own: "ON", consented: true }));
    world.reply.set("PUT /v1/assistant/me", () => refusal("INTERNAL", 500));
    render(<Page />);
    await openSettings();
    const own = within(screen.getByRole("group", { name: "My own switch" }));
    await userEvent.click(own.getByRole("button", { name: "Off" }));
    await waitFor(() => expect(world.calls.some((c) => c.method === "PUT" && c.path === "/v1/assistant/me")).toBe(true));
    expect(world.calls.find((c) => c.method === "PUT" && c.path === "/v1/assistant/me")!.body).toEqual({ on: false });
    expect((await screen.findByRole("alert")).textContent).toMatch(/still on/i);
    expect(own.getByRole("button", { name: "On" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps the yes on OWN_SWITCH_OFF and turns on own switch with ownNotice.version", async () => {
    const world = server(makeStatus({ own: "OFF", consented: false }));
    world.reply.set(`PUT /v1/groups/${GROUP}/assistant/consent`, () => json({
      ok: false, reason: "OWN_SWITCH_OFF", sentence: "Your own switch for Sync is off, so nothing you write is read. Switch it on.",
    }));
    render(<Page />);
    await openSettings();
    await userEvent.click(within(screen.getByRole("group", { name: "Read my words" })).getByRole("button", { name: "Yes" }));
    const card = within(await screen.findByRole("region", { name: "May Sync read what you write here?" }));
    await userEvent.click(card.getByRole("button", { name: "Yes" }));

    await waitFor(() => expect(world.calls.some((c) => c.path.endsWith("/consent"))).toBe(true));
    expect(world.calls.filter((c) => c.path === "/v1/assistant/me")).toHaveLength(0);
    expect(await screen.findByText(/Your yes is kept, but nothing you write is read because your own switch is off\./)).toBeTruthy();

    world.status = makeStatus({ own: "OFF", consented: true });
    announceAssistantNews({ turnId: turn().id, groupId: GROUP, state: "DONE" });
    await userEvent.click(await screen.findByRole("button", { name: "Turn on my switch" }));
    await waitFor(() => expect(world.calls.some((c) => c.method === "PUT" && c.path === "/v1/assistant/me")).toBe(true));
    expect(world.calls.find((c) => c.method === "PUT" && c.path === "/v1/assistant/me")!.body).toEqual({ on: true, noticeVersion: 1 });
  });

  it("treats UNSET with group consent as consented in the group without asking for the yes card again", async () => {
    const world = server(makeStatus({ own: "UNSET", consented: true }));
    render(<Page />);
    await screen.findByRole("button", { name: "Ask Sync" });
    await userEvent.type(box(), "@Sync what is cash?{Enter}");
    await waitFor(() => expect(world.calls.some((c) => c.path.endsWith("/messages"))).toBe(true));
    await new Promise((done) => setTimeout(done, HOLD_MS + 200));
    expect(screen.queryByRole("region", { name: "May Sync read what you write here?" })).toBeNull();
  }, 10_000);
});

describe("every unreadableReason in What Sync remembers", () => {
  const wish = (over: Partial<AssistantWish> = {}): AssistantWish => ({
    id: "dddddddd-1111-4111-8111-dddddddddddd",
    group: { id: GROUP, name: "Flat 12" },
    owner: { id: ME, name: "Ada" },
    topic: "THINGS_TO_AVOID",
    words: "keep half safe",
    state: "CONFIRMED",
    revision: 1,
    saidAt: "2026-12-09T10:00:00.000Z",
    until: "2027-06-23T10:00:00.000Z",
    readable: false,
    unreadableReason: "BEFORE_CONSENT",
    ...over,
  });

  it.each([
    ["NOT_CONFIRMED", { state: "SUGGESTED" as const, unreadableReason: "NOT_CONFIRMED" as const }, null, "Yes: keep half safe"],
    ["EXPIRED", { unreadableReason: "EXPIRED" as const }, /Out of date/, "Yes: keep half safe"],
    ["NO_CONSENT", { unreadableReason: "NO_CONSENT" as const }, /You have no yes in this group/, "Read the notice: keep half safe"],
    ["BEFORE_CONSENT", { unreadableReason: "BEFORE_CONSENT" as const }, /Confirmed before your current yes/, "Confirm again: keep half safe"],
    ["OWN_SWITCH_OFF", { unreadableReason: "OWN_SWITCH_OFF" as const }, /Your own switch is off/, "Turn on my switch: keep half safe"],
    ["SOURCE_GONE", { unreadableReason: "SOURCE_GONE" as const }, /message it came from is gone/, "Forget: keep half safe"],
    ["HELD_BACK", { unreadableReason: "HELD_BACK" as const }, /^Sync doesn't use this one\.$/, null],
  ] as const)("renders %s with plain text and the right button", async (_name, over, pattern, buttonLabel) => {
    const onKeep = vi.fn();
    const onOpenConsent = vi.fn();
    const onTurnOnOwnSwitch = vi.fn();
    render(
      <Memory
        groupId={GROUP} me={ME} wishes={{ mine: [wish(over)], group: [] }} failed={false} forgotten={[]} busy={false} note={null}
        now={Date.parse("2026-12-26T10:00:00.000Z")}
        onRetry={() => {}} onChange={async () => true} onKeep={onKeep} onForget={() => {}} onUndo={() => {}} onForgetAll={() => {}}
        onOpenConsent={onOpenConsent} onTurnOnOwnSwitch={onTurnOnOwnSwitch}
      />,
    );
    if (pattern) {
      expect(screen.getByText(pattern)).toBeTruthy();
    }
    if (buttonLabel) {
      expect(screen.getByRole("button", { name: buttonLabel })).toBeTruthy();
    } else {
      // HELD_BACK stays neutral and offers no confirm/re-enable button.
      expect(screen.queryByRole("button", { name: /Yes|Confirm again|Read the notice|Turn on/ })).toBeNull();
      expect(screen.queryByText(/safety|distress|flagged|harm/i)).toBeNull();
    }
  });

  it("renders HELD_BACK neutrally on others' wishes without buttons or hints", () => {
    const theirs = wish({ id: "ffffffff-1111-4111-8111-ffffffffffff", owner: { id: RAVI, name: "Ravi" }, words: "keep cash", unreadableReason: "HELD_BACK" });
    render(
      <Memory
        groupId={GROUP} me={ME} wishes={{ mine: [], group: [theirs] }} failed={false} forgotten={[]} busy={false} note={null}
        now={Date.parse("2026-12-26T10:00:00.000Z")}
        onRetry={() => {}} onChange={async () => true} onKeep={() => {}} onForget={() => {}} onUndo={() => {}} onForgetAll={() => {}}
      />,
    );
    const others = within(screen.getByRole("region", { name: "Others in this group" }));
    expect(others.getByText("Sync doesn't use this one.")).toBeTruthy();
    expect(others.queryByRole("button")).toBeNull();
    expect(others.queryByText(/safety|distress|flagged|harm/i)).toBeNull();
  });
});

describe("refused answer with figures alone", () => {
  it("shows our refusal sentence above the figures with value and meaning together when the check refused the answer", () => {
    const printed = "300.00 USDC · group cash · ledger 16:40";
    const refused = answer({
      outcome: "CANNOT_ANSWER",
      reason: "ANSWER_REFUSED",
      noAi: true,
      blocks: [{
        kind: "SENTENCE",
        parts: [{ kind: "FACT", fact: "f_bcdfghjk_b", printed }],
        sources: [{ kind: "FACT", printed, value: "300.00 USDC", what: "group cash", source: "ledger", at: "2026-12-25T10:00:00.000Z", state: "OK" }],
      }],
    });
    const { container } = render(<Answer answer={refused as never} groupId={GROUP} onShowMessage={() => {}} />);
    expect(screen.getByText("I can't answer that safely.")).toBeTruthy();
    expect(screen.getByText(/Only these figures are shown\./)).toBeTruthy();
    expect(container.querySelector(".sync-figure-big")!.textContent).toBe("300.00 USDC");
    expect(container.querySelector(".sync-fact-line")!.textContent).toMatch(/^Group cash · ledger, /);
    expect(MESSAGE_ID).toBeTruthy();
  });
});

describe("quotes and own absence sentences", () => {
  it("accepts an empty quote in the shape check and renders a plain fallback without empty quotation marks", () => {
    const raw = answer({
      blocks: [{ kind: "QUOTE", messageId: MESSAGE_ID, name: "Mei", at: "2026-12-25T10:00:00.000Z", text: "" }],
    });
    const parsed = readAnswer(raw);
    expect(parsed).not.toBeNull();
    const { container } = render(<Answer answer={parsed!} groupId={GROUP} onShowMessage={() => {}} />);
    expect(container.querySelector("blockquote")).toBeNull();
    expect(screen.getByText("Too long to show here. Open the message.")).toBeTruthy();
    expect(screen.getByText("Mei")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show message" })).toBeTruthy();
  });

  it("renders a cut quote with leading and trailing ellipses cleanly", () => {
    const raw = answer({
      blocks: [{ kind: "QUOTE", messageId: MESSAGE_ID, name: "Mei", at: "2026-12-25T10:00:00.000Z", text: "…Keep at least 20% in cash please.…" }],
    });
    const parsed = readAnswer(raw);
    expect(parsed).not.toBeNull();
    const { container } = render(<Answer answer={parsed!} groupId={GROUP} onShowMessage={() => {}} />);
    expect(container.querySelector("blockquote")!.textContent).toBe("…Keep at least 20% in cash please.…");
  });

  it("shows the new own absence sentence whole", () => {
    const sentence = "I see nothing of yours waiting to be paid in what I read (records: 0, messages: 2, read at 16:40).";
    const parsed = readAnswer(answer({
      blocks: [{ kind: "SENTENCE", parts: [{ kind: "TEXT", text: sentence }], sources: [{ kind: "HELP", title: "When you don't know if a payment went through" }] }],
    }));
    expect(parsed).not.toBeNull();
    render(<Answer answer={parsed!} groupId={GROUP} onShowMessage={() => {}} />);
    expect(screen.getByText(sentence)).toBeTruthy();
  });

  it("explains when a quote's message is erased or not on this screen", async () => {
    const missingId = "00000000-0000-4000-8000-000000000999";
    const world = server(makeStatus(), new Map());
    world.groupTurns = [turn({
      answer: answer({ blocks: [{ kind: "QUOTE", messageId: missingId, name: "Mei", at: "2026-12-25T10:00:00.000Z", text: "" }] }),
    })];
    render(<Page events={[said("2", "@Sync what did Mei say?", ME)]} />);
    await userEvent.click(await screen.findByRole("button", { name: "Show message" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/erased or not on this screen/i);
  });
});

describe("keyboard focus after answering Settings yes card, Switch on, and Turn on my switch", () => {
  it("returns focus to Read my words Yes when answered by keyboard in Settings, and not after a click", async () => {
    server(makeStatus({ own: "ON", consented: false }));
    render(<Page />);
    await openSettings();
    const readYes = within(screen.getByRole("group", { name: "Read my words" })).getByRole("button", { name: "Yes" });
    await userEvent.click(readYes);
    const card = within(await screen.findByRole("region", { name: "May Sync read what you write here?" }));
    card.getByRole("button", { name: "No" }).focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("region", { name: "May Sync read what you write here?" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(readYes));

    // Answering with a pointer click must not pull focus onto the button.
    await userEvent.click(readYes);
    const cardAgain = within(await screen.findByRole("region", { name: "May Sync read what you write here?" }));
    const noBtn = cardAgain.getByRole("button", { name: "No" });
    await userEvent.click(noBtn);
    await waitFor(() => expect(screen.queryByRole("region", { name: "May Sync read what you write here?" })).toBeNull());
    expect(document.activeElement).not.toBe(readYes);
  });

  it("returns focus to My own switch On when answered by keyboard in Settings", async () => {
    server(makeStatus({ own: "UNSET", consented: true }));
    render(<Page />);
    await openSettings();
    const ownOn = within(screen.getByRole("group", { name: "My own switch" })).getByRole("button", { name: "On" });
    await userEvent.click(ownOn);
    const card = within(await screen.findByRole("region", { name: "Turn on your own switch for Sync?" }));
    card.getByRole("button", { name: "Yes" }).focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Turn on your own switch for Sync?" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(ownOn));
  });

  it("moves focus to the message box when Switch on or Turn on my switch is used by keyboard, not by click", async () => {
    // Switch on in group note
    const world1 = server(makeStatus({ own: "ON", consented: true, on: false }));
    render(<Page />);
    await screen.findByRole("button", { name: "Ask Sync" });
    await userEvent.type(box(), "@Sync hi{Enter}");
    const switchOn = await screen.findByRole("button", { name: "Switch on" }, LATER);
    switchOn.focus();
    world1.status = makeStatus({ own: "ON", consented: true, on: true });
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Switch on" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(box()));
    cleanup();

    // Turn on my switch in group note (keyboard)
    const world2 = server(makeStatus({ own: "OFF", consented: true, on: true }));
    render(<Page />);
    await screen.findByRole("button", { name: "Ask Sync" });
    await userEvent.type(box(), "@Sync hi{Enter}");
    const turnOn = await screen.findByRole("button", { name: "Turn on my switch" }, LATER);
    turnOn.focus();
    world2.status = makeStatus({ own: "ON", consented: true, on: true });
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Turn on my switch" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(box()));
    cleanup();

    // Turn on my switch by click does not steal focus to message box
    const world3 = server(makeStatus({ own: "OFF", consented: true, on: true }));
    render(<Page />);
    await screen.findByRole("button", { name: "Ask Sync" });
    await userEvent.type(box(), "@Sync hi{Enter}");
    const turnOnClick = await screen.findByRole("button", { name: "Turn on my switch" }, LATER);
    world3.status = makeStatus({ own: "ON", consented: true, on: true });
    await userEvent.click(turnOnClick);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Turn on my switch" })).toBeNull());
    expect(document.activeElement).not.toBe(box());
  }, 15_000);
});
