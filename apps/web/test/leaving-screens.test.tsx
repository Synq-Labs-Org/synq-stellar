// @vitest-environment jsdom
/** LOCAL_UNIT. Leaving, removing and erasing: what is asked, what is said, and that nothing is sent twice or claimed early. */
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Bubble, HOLD_MS } from "../src/views/leaving/Bubble.tsx";
import { Departed } from "../src/views/leaving/Departed.tsx";
import { AI_WAIT_MS } from "../src/views/leaving/EraseMessage.tsx";
import { depart, departureOf } from "../src/views/leaving/departure.ts";
import { LeaveGroup } from "../src/views/leaving/LeaveGroup.tsx";
import { RemoveMember } from "../src/views/leaving/RemoveMember.tsx";
import { chatEvent, GROUP, HASH, json, refusal } from "./helpers.ts";

const RAVI = "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb";
const free = { open: [] as string[], rulesNameYou: null as string | null };

type Answer = () => Response | Promise<Response>;
let calls: { call: string; key: string | null }[] = [];
let answers: Record<string, Answer[]> = {};
/** Each call takes the next answer for it; the last one stays. */
const on = (call: string, ...list: Answer[]) => { answers[call] = list; };
const sent = (call: string) => calls.filter((c) => c.call === call);
const members = (...ids: string[]) => () => json({
  group: { id: GROUP, chainGroupId: HASH, name: "Trip", createdBy: RAVI },
  members: ids.map((userId) => ({ userId, displayName: "Ravi", role: "MEMBER", smartAccount: null })),
});
const lost: Answer = () => Promise.reject(new TypeError("Failed to fetch"));

beforeEach(() => {
  calls = []; answers = {};
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const call = `${init.method ?? "GET"} ${url.split("?")[0]!.replace(`/v1/groups/${GROUP}`, "")}`;
    calls.push({ call, key: new Headers(init.headers).get("idempotency-key") });
    const list = answers[call];
    if (!list?.length) return refusal("RESOURCE_NOT_FOUND", 404);
    return (list.length > 1 ? list.shift()! : list[0]!)();
  }));
});
afterEach(() => { cleanup(); depart(GROUP, null); Reflect.deleteProperty(navigator, "locks"); vi.unstubAllGlobals(); vi.useRealTimers(); });

const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
const leaveDialog = (heir: string | null = null) => render(<LeaveGroup groupId={GROUP} name="Trip" heir={heir} onClose={vi.fn()} />);
const askedToLeave = async () => { await screen.findByRole("button", { name: "Leave group" }); };

describe("leaving a group", () => {
  it("asks the server first, with the keyboard on Stay, and says nothing about having left", async () => {
    on("GET /leave", () => new Promise<Response>(() => {}));
    leaveDialog();
    expect(screen.getByRole("status").textContent).toContain("Checking what is still yours");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Stay" }));
    expect(screen.queryByRole("button", { name: "Leave group" })).toBeNull();
    expect(sent("POST /leave")).toEqual([]);
  });

  it("checks again on confirming, sends once, and records it as left only when the server says so", async () => {
    let answer!: (r: Response) => void;
    on("GET /leave", () => json(free));
    on("POST /leave", () => new Promise<Response>((done) => { answer = done; }));
    leaveDialog("Ravi");
    await askedToLeave();
    expect(screen.getByText("Ravi takes over as the group's maker.")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Leave group" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(sent("POST /leave")).toHaveLength(1));
    expect(sent("GET /leave")).toHaveLength(2);
    expect(departureOf(GROUP)).toBe("sending");
    await act(async () => answer(json({ left: true, ...free })));
    await waitFor(() => expect(departureOf(GROUP)).toBe("left"));
    expect(sent("POST /leave")).toHaveLength(1);
  });

  it("shows the new answer and sends nothing when something changed", async () => {
    on("GET /leave", () => json(free), () => json({ open: ["SHARES"], rulesNameYou: null }));
    leaveDialog();
    await askedToLeave();
    await click("Leave group");
    await screen.findByRole("dialog", { name: "You can't leave yet" });
    expect(screen.getByText("Something changed since you opened this. Read it again.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Take out" }).getAttribute("href")).toBe(`#/g/${GROUP}/vault?leave`);
    expect(sent("POST /leave")).toEqual([]);
  });

  it("lists all that is still open, in the server's words, with no way to leave", async () => {
    on("GET /leave", () => json({ open: ["SHARES", "WITHDRAWAL", "DEPOSIT", "PAYMENT", "SIGNATURE"], rulesNameYou: null }));
    leaveDialog();
    await screen.findByText("Take your money out first.");
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    expect(screen.getAllByText("Waiting")).toHaveLength(3);
    expect(screen.getByRole("link", { name: "See it" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Leave group" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Stay" }));
  });

  it("needs a tick where the group could never start without the person", async () => {
    on("GET /leave", () => json({ open: [], rulesNameYou: "FIRST" }));
    on("POST /leave", () => json({ left: true, open: [], rulesNameYou: "FIRST" }));
    leaveDialog();
    await screen.findByRole("dialog", { name: "The group can't start without you" });
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Leave group" });
    expect(button.disabled).toBe(true);
    await userEvent.click(screen.getByRole("checkbox", { name: "I understand this group will never start" }));
    await userEvent.click(button);
    await waitFor(() => expect(departureOf(GROUP)).toBe("left"));
  });

  it("says nobody leaves while the ledger cannot be read", async () => {
    on("GET /leave", () => refusal("READ_UNAVAILABLE", 503));
    leaveDialog();
    expect((await screen.findByRole("alert")).textContent).toBe("The ledger could not be read. Nobody leaves until it can.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("does not know after a lost answer, looks without sending, and asks under a new key only when pressed", async () => {
    on("GET /leave", () => json(free));
    on("POST /leave", lost);
    leaveDialog();
    await askedToLeave();
    await click("Leave group");
    await screen.findByRole("dialog", { name: "We don't know yet" });
    expect(departureOf(GROUP)).toBe("unknown");
    await click("Look again");
    await askedToLeave();
    expect(sent("POST /leave")).toHaveLength(1);
    expect(departureOf(GROUP)).toBeNull();
  });

  it("learns on looking again that it did leave", async () => {
    on("GET /leave", () => json(free), () => json(free), () => refusal("GROUP_NOT_FOUND", 404));
    on("POST /leave", lost);
    leaveDialog();
    await askedToLeave();
    await click("Leave group");
    await screen.findByRole("button", { name: "Look again" });
    await click("Look again");
    await waitFor(() => expect(departureOf(GROUP)).toBe("left"));
  });

  it("sends nothing while another tab holds the same request", async () => {
    on("GET /leave", () => json(free));
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_n: string, _o: unknown, work: (lock: null) => unknown) => Promise.resolve(work(null)) } });
    leaveDialog();
    await askedToLeave();
    await click("Leave group");
    await screen.findByText("This is already being done in another tab.");
    expect(sent("POST /leave")).toEqual([]);
  });
});

describe("after one is out", () => {
  it("says left only for the person's own leaving, and otherwise only that they are not in it", () => {
    depart(GROUP, "left");
    const first = render(<Departed groupId={GROUP} name="Trip" />);
    expect(screen.getByRole("heading", { name: "You left Trip" })).toBeTruthy();
    first.unmount();
    depart(GROUP, null);
    render(<Departed groupId={GROUP} name="Trip" />);
    expect(screen.getByRole("heading", { name: "You're not in this group any more" })).toBeTruthy();
    expect(screen.queryByText(/Trip/)).toBeNull();
  });
});

describe("removing a member", () => {
  const view = (onRemoved = vi.fn()) => {
    render(<RemoveMember groupId={GROUP} userId={RAVI} name="Ravi" chatId="c1" onRemoved={onRemoved} onClose={vi.fn()} />);
    return onRemoved;
  };
  const DELETE = `DELETE /members/${RAVI}`;

  it("has the keyboard on Keep, and says removed only when the server does", async () => {
    on("GET ", members(RAVI));
    on(DELETE, () => json({ removed: true, why: [] }));
    const onRemoved = view();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Keep" }));
    await click("Remove Ravi");
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1));
    expect(sent(DELETE)).toHaveLength(1);
  });

  it("shows each reason for a refusal with what to do", async () => {
    on("GET ", members(RAVI));
    on(DELETE, () => json({ removed: false, why: ["NAMED_IN_RULES", "HOLDS_SOMETHING"] }));
    const onRemoved = view();
    await click("Remove Ravi");
    await screen.findByRole("dialog", { name: "Ravi can't be removed" });
    expect(screen.getByText("The group's rules or set-up still name this person.")).toBeTruthy();
    expect(screen.getByText("Only they can take it out.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Decisions" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Message" }).getAttribute("href")).toBe("#/people/chat/c1");
    expect(onRemoved).not.toHaveBeenCalled();
  });

  it("sends nothing about somebody who has gone meanwhile", async () => {
    on("GET ", members());
    view();
    await click("Remove Ravi");
    await screen.findByText("Ravi is no longer in the group.");
    expect(sent(DELETE)).toEqual([]);
  });

  it("does not know after a lost answer, and looks without sending again", async () => {
    on("GET ", members(RAVI), members());
    on(DELETE, lost);
    const onRemoved = view();
    await click("Remove Ravi");
    await screen.findByRole("dialog", { name: "We don't know yet" });
    expect(onRemoved).not.toHaveBeenCalled();
    await click("Look again");
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1));
    expect(sent(DELETE)).toHaveLength(1);
  });
});

describe("a message and erasing it", () => {
  const event = chatEvent("7");
  const erased = chatEvent("7", "MESSAGE", { text: "Message removed", erased: true });
  const page = (...events: unknown[]) => () => json({ events, cursor: "7" });
  const DELETE = `DELETE /messages/${event.id}`;
  const own = (onErased = vi.fn()) => {
    render(<Bubble text="the code is 4471" erase={{ groupId: GROUP, id: event.id, seq: "7", onErased }} />);
    return onErased;
  };
  const open = async () => {
    screen.getByText("the code is 4471").focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(screen.getByRole("menuitem", { name: "Erase" }));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Erase" }).disabled).toBe(false));
  };

  it("opens from the keyboard, and Escape gives the keyboard back to the message", async () => {
    own();
    const words = screen.getByText("the code is 4471");
    words.focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Copy" }));
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Erase" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(words);
  });

  it("opens on a long press of a finger and not of a mouse", () => {
    vi.useFakeTimers();
    own();
    const words = screen.getByText("the code is 4471");
    // The test's page has no PointerEvent, so what kind of pointer pressed is put on the event by hand.
    const down = (pointerType: string) => fireEvent(words, Object.assign(createEvent.pointerDown(words), { pointerType }));
    down("mouse");
    act(() => { vi.advanceTimersByTime(HOLD_MS * 2); });
    expect(screen.queryByRole("menu")).toBeNull();
    down("touch");
    act(() => { vi.advanceTimersByTime(HOLD_MS); });
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("offers only Copy on somebody else's message, and nothing once erased", async () => {
    const shown = render(<Bubble text="theirs" />);
    fireEvent.contextMenu(screen.getByText("theirs"));
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Copy"]);
    expect(screen.queryByRole("button", { name: "Actions for your message" })).toBeNull();
    shown.unmount();
    render(<Bubble text="Message removed" erased />);
    fireEvent.contextMenu(screen.getByText("Message removed"));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  const LINE = "If Sync read it, its AI service keeps it up to 30 days, longer if flagged";
  const status = (allowed: boolean, on_: boolean) => () => json({
    available: true, reason: null, sentence: null, me: { on: true, switch: "UNSET" },
    group: { allowed, on: on_, consented: on_, consentedOlder: false, newLines: [] }, notice: { version: 2, lines: ["x"] }, ownNotice: { version: 1, lines: ["x"] },
  });

  it.each([
    ["the AI is on", status(true, true), 1],
    ["it is off in the group now", status(true, false), 1],
    ["the read fails", () => Promise.reject(new TypeError("Failed to fetch")), 1],
    ["the server cannot say", () => refusal("READ_UNAVAILABLE", 503), 1],
    ["the server has no AI", () => refusal("ROUTE_NOT_FOUND", 404), 0],
    ["the AI was never opened to the group", status(false, false), 0],
  ] as const)("says whether the AI service may keep a copy when %s", async (_when, answer, count) => {
    on("GET /assistant", answer);
    own();
    await open();
    await waitFor(() => expect((screen.getByRole("button", { name: "Erase" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryAllByText(LINE)).toHaveLength(count);
    expect(screen.getByText("People who read or copied it still have it")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Keep" }));
  });

  it("does not wait for a slow read of the AI: after a second it says so and can erase", async () => {
    let answer!: (response: Response) => void;
    on("GET /assistant", () => new Promise<Response>((done) => { answer = done; }));
    own();
    screen.getByText("the code is 4471").focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(screen.getByRole("menuitem", { name: "Erase" }));
    const erase = screen.getByRole("button", { name: "Erase" }) as HTMLButtonElement;
    expect(erase.disabled).toBe(true);
    await waitFor(() => expect(erase.disabled).toBe(false), { timeout: AI_WAIT_MS + 1000 });
    expect(screen.getByText(LINE)).toBeTruthy();
    // A later "never opened" does not take back what was said.
    await act(async () => answer(status(false, false)()));
    expect(screen.getByText(LINE)).toBeTruthy();
  });

  it("still erases when the AI's state cannot be read, and hands on what the server answered", async () => {
    on("GET /messages", page(event));
    on(DELETE, () => json(erased));
    const onErased = own();
    await open();
    await click("Erase");
    await waitFor(() => expect(onErased).toHaveBeenCalledWith(erased));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent(DELETE)).toHaveLength(1);
  });

  it("does not say erased after a lost answer, and reads before anything else is sent", async () => {
    on("GET /messages", page(event), page(erased));
    on(DELETE, lost);
    const onErased = own();
    await open();
    await click("Erase");
    await screen.findByRole("dialog", { name: "We don't know yet" });
    expect(onErased).not.toHaveBeenCalled();
    await click("Look again");
    await waitFor(() => expect(onErased).toHaveBeenCalledWith(erased));
    expect(sent(DELETE)).toHaveLength(1);
  });

  it("asks a direct chat nothing about the AI", async () => {
    render(<Bubble text="mine" erase={{ chatId: "c1", id: "m1", seq: "2", onErased: vi.fn() }} />);
    fireEvent.contextMenu(screen.getByText("mine"));
    await userEvent.click(screen.getByRole("menuitem", { name: "Erase" }));
    expect(screen.queryByText(/AI service/)).toBeNull();
    expect(calls).toEqual([]);
  });
});
