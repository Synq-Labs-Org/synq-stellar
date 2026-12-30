// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, People as PeopleData, Person } from "@sync-stellar/schemas";
import { App } from "../src/App.tsx";
import { usernameProblem } from "../src/lib/names.ts";
import { openPeopleStream, type StreamHandlers } from "../src/lib/stream.ts";
import { readImage } from "../../../packages/conversation/src/photo.ts";
import { jpeg, png, pngChunk, segment, textChunk } from "../../../tests/integration/people/images.ts";
import { withoutMetadata } from "../src/lib/photo.ts";
import { PAUSE_MS } from "../src/lib/useAvailability.ts";
import { usePeople, type PeopleLive } from "../src/lib/usePeople.ts";
import * as signing from "../src/lib/signing.ts";
import { Auth } from "../src/views/Auth.tsx";
import { AddPeople } from "../src/views/AddPeople.tsx";
import { Chat } from "../src/views/Chat.tsx";
import { ChooseUsername } from "../src/views/ChooseUsername.tsx";
import { DirectChat } from "../src/views/DirectChat.tsx";
import { InvitedBy } from "../src/views/InvitedBy.tsx";
import { InviteLink } from "../src/views/InviteLink.tsx";
import { People } from "../src/views/People.tsx";
import { ProfilePhoto } from "../src/views/ProfilePhoto.tsx";
import { GROUP, json, refusal } from "./helpers.ts";

const id = (n: number): string => `${n}0000000-0000-4000-8000-000000000000`;
const at = "2026-12-23T10:00:00.000Z";
const person = (n: number, username: string, over: Partial<Person> = {}): Person =>
  ({ userId: id(n), username, displayName: `${username} name`, photo: null, relation: "NONE", requestId: null, chatId: null, ...over });
const data = (over: Partial<PeopleData> = {}): PeopleData =>
  ({ contacts: [], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "0", ...over });
const live = (over: Partial<PeopleData> = {}): PeopleLive =>
  ({ data: data(over), error: null, loading: false, reload: vi.fn(), set: vi.fn(), stream: "live", listen: () => () => {} });

type Call = { method: string; url: string; body: unknown; key: string | undefined };
function server(answer: (call: Call) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url === "/v1/auth/options") return json({ email: false, wallet: false });
    const call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : undefined, key: (init.headers as Record<string, string>)["idempotency-key"] };
    calls.push(call);
    return answer(call);
  }));
  return calls;
}

beforeEach(() => sessionStorage.clear());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); location.hash = ""; });

const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
const said = () => document.querySelector(".said")!.textContent;
const type = (value: string) => fireEvent.change(screen.getByLabelText("Username"), { target: { value } });
const pause = (ms = PAUSE_MS) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("the username check", () => {
  it("says why a name is not allowed, without asking", () => {
    expect(usernameProblem("rahul_9")).toBeNull();
    expect(usernameProblem("ab")).toMatch("at least 3");
    expect(usernameProblem("9abc")).toMatch("start with a letter");
    expect(usernameProblem("a".repeat(21))).toMatch("at most 20");
    expect(usernameProblem("ra-hul")).toMatch("Only the letters");
  });

  it("asks after a pause, normalises, and never lets an old answer replace a newer one", async () => {
    vi.useFakeTimers();
    const answers = new Map<string, (r: Response) => void>();
    const calls = server((c) => new Promise<Response>((resolve) => answers.set(c.url.split("/").at(-1)!, resolve)));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    await act(async () => {});
    type("@Rah"); await pause(PAUSE_MS - 50);
    expect(calls).toHaveLength(0);
    expect(said()).toBe("Checking…");
    await pause();
    type("rahul"); await pause();
    expect(calls.map((c) => c.url)).toEqual(["/v1/usernames/rah", "/v1/usernames/rahul"]);
    await act(async () => answers.get("rahul")!(json({ status: "TAKEN" })));
    await pause();
    await act(async () => answers.get("rah")!(json({ status: "AVAILABLE" })));
    await pause();
    expect(said()).toBe("@rahul is taken.");
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector(".said")!.getAttribute("aria-live")).toBe("polite");
  });

  it.each([["AVAILABLE", "@sam is available.", false], ["RESERVED", "@sam is reserved.", true]] as const)("shows %s", async (status, words, stopped) => {
    server(() => json({ status }));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    await userEvent.type(await screen.findByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(said()).toBe(words));
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(stopped);
  });

  it("says when it could not check, and checks again on request", async () => {
    let fail = true;
    server(() => (fail ? refusal("RATE_LIMITED", 429) : json({ status: "AVAILABLE" })));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    await userEvent.type(await screen.findByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(said()).toContain("Could not check. Too many requests."));
    fail = false;
    await click("Check again");
    await vi.waitFor(() => expect(said()).toBe("@sam is available."));
  });
});

describe("sign up", () => {
  const session = { user: { id: id(1), displayName: "Sam", username: "sam" }, expiresAt: "2027-01-01T00:00:00.000Z" };
  const toStepTwo = async () => {
    await userEvent.type(await screen.findByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(said()).toBe("@sam is available."));
    await click("Continue");
    expect(document.activeElement).toBe(screen.getByLabelText("Display name"));
    await userEvent.type(screen.getByLabelText("Display name"), "Sam Example");
  };

  it("says in place that a display name is kept for Sync, and asks for no passkey", async () => {
    const passkey = vi.spyOn(signing, "register");
    server((c) => (c.url.startsWith("/v1/usernames/") ? json({ status: "AVAILABLE" }) : refusal("DISPLAY_NAME_RESERVED", 400)));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    await toStepTwo();
    await click("Create passkey");
    const message = "This name is kept for Sync. Please choose another.";
    await screen.findByText(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
    const field = screen.getByLabelText("Display name") as HTMLInputElement;
    expect([field.value, document.activeElement === field, field.getAttribute("aria-invalid")]).toEqual(["Sam Example", true, "true"]);
    expect((screen.getByRole("button", { name: "Create passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect(passkey).not.toHaveBeenCalled();
  });

  it("goes back to step one, with the text kept, when the name is lost", async () => {
    server((c) => (c.url.startsWith("/v1/usernames/") ? json({ status: "AVAILABLE" }) : refusal("USERNAME_TAKEN", 409)));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    await toStepTwo();
    await click("Create passkey");
    const input = await screen.findByLabelText("Username");
    expect((input as HTMLInputElement).value).toBe("sam");
    expect(document.activeElement).toBe(input);
    expect(said()).toBe("@sam is taken.");
    expect(screen.getByRole("alert").textContent).toContain("That username is taken.");
  });

  it("sends the username, and the invite it was opened with, before the passkey", async () => {
    vi.spyOn(signing, "register").mockResolvedValue({ challengeId: id(3), credential: {} } as never);
    const token = "t".repeat(43);
    const onSignedIn = vi.fn();
    const calls = server((c) => c.url.startsWith("/v1/usernames/") ? json({ status: "AVAILABLE" })
      : c.url.startsWith("/v1/invite-links/") ? json({ person: person(2, "asha") })
        : c.url === "/v1/auth/challenge" ? json({ challengeId: id(3), expiresAt: at, publicKey: {} }) : json(session));
    render(<Auth notice={null} invite={token} onSignedIn={onSignedIn} />);
    expect((await screen.findByText(/Signing up sends/)).textContent).toBe("Signing up sends @asha a contact request.");
    await toStepTwo();
    await click("Create passkey");
    await vi.waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(session, undefined));
    expect(calls.find((c) => c.url === "/v1/auth/challenge")!.body).toEqual({ purpose: "REGISTER", displayName: "Sam Example", username: "sam", invite: token });
  });

  it("says when the account was made but the name went elsewhere, with the text kept", async () => {
    vi.spyOn(signing, "register").mockResolvedValue({ challengeId: id(3), credential: {} } as never);
    const nameless = { ...session, user: { ...session.user, username: null } };
    const onSignedIn = vi.fn();
    server((c) => c.url.startsWith("/v1/usernames/") ? json({ status: "AVAILABLE" })
      : c.url === "/v1/auth/challenge" ? json({ challengeId: id(3), expiresAt: at, publicKey: {} }) : json(nameless));
    render(<Auth notice={null} onSignedIn={onSignedIn} />);
    await toStepTwo();
    await click("Create passkey");
    await vi.waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(nameless, "sam"));
    cleanup();
    sessionStorage.setItem("sync.username-later.u", "1");
    render(<ChooseUsername userId="u" lost="sam" onChosen={() => {}} />);
    expect(screen.getByRole("alert").textContent).toContain("@sam went to someone else");
    expect((screen.getByLabelText("Username") as HTMLInputElement).value).toBe("sam");
  });

  it("says a dead invite link is dead and leaves sign-up open", async () => {
    server(() => refusal("RESOURCE_NOT_FOUND", 404));
    render(<Auth notice={null} invite={"t".repeat(43)} onSignedIn={() => {}} />);
    expect(await screen.findByText(/no longer works/)).toBeTruthy();
    expect(screen.getByLabelText("Username")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in with passkey" })).toBeTruthy();
  });
});

describe("choosing a username later", () => {
  it("can be put off and brought back, with focus following", async () => {
    render(<ChooseUsername userId="u" onChosen={() => {}} />);
    await click("Not now");
    const back = screen.getByRole("button", { name: "Choose a username" });
    await vi.waitFor(() => expect(document.activeElement).toBe(back));
    await userEvent.click(back);
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Username")));
  });

  it("sets it, and a name lost on the way is said without losing the text", async () => {
    let taken = true;
    const onChosen = vi.fn();
    server((c) => c.url.startsWith("/v1/usernames/") ? json({ status: "AVAILABLE" })
      : taken ? refusal("USERNAME_TAKEN", 409) : json({ userId: id(1), username: "sam", displayName: "Sam", photo: null }));
    render(<ChooseUsername userId="u" onChosen={onChosen} />);
    await userEvent.type(screen.getByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(said()).toBe("@sam is available."));
    await click("Choose this username");
    await vi.waitFor(() => expect(said()).toBe("@sam is taken."));
    taken = false;
    await userEvent.type(screen.getByLabelText("Username"), "2");
    await vi.waitFor(() => expect(said()).toBe("@sam2 is available."));
    await click("Choose this username");
    await vi.waitFor(() => expect(onChosen).toHaveBeenCalledWith("sam"));
  });

  it("does not stand in the way of the rest of the app", async () => {
    server((c) => c.url === "/v1/auth/session" ? json({ user: { id: id(1), displayName: "Old" }, expiresAt: "2027-01-01T00:00:00.000Z" })
      : c.url === "/v1/groups" ? json({ groups: [{ id: GROUP, chainGroupId: "ab".repeat(32), name: "Trip", createdBy: id(1) }] })
        : refusal("CAPABILITY_UNAVAILABLE", 503));
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Choose your username" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Choose a chat, or start a group" })).toBeTruthy();
    expect(await screen.findAllByText("Trip")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("finding someone", () => {
  const find = async (value: string) => {
    if (!screen.queryByRole("dialog", { name: "Add a friend" })) await click("Add friend");
    const box = screen.getByRole("searchbox", { name: "Their exact username" });
    await userEvent.clear(box);
    await userEvent.type(box, `${value}{Enter}`);
  };

  it.each([
    ["NONE", "button", "Add @rahul"], ["INCOMING", "button", "Accept @rahul"], ["CONTACT", "link", "Message @rahul"], ["BLOCKED", "button", "Unblock @rahul"],
  ] as const)("shows the one button for %s", async (relation, role, name) => {
    server((c) => (c.url.startsWith("/v1/people/find") ? json({ person: person(2, "rahul", { relation, requestId: id(5), chatId: id(6) }) }) : json({ link: null })));
    render(<People people={live()} me={id(1)} onJoined={() => {}} />);
    await find("@Rahul");
    const card = (await screen.findByText("@rahul", { selector: ".handle" })).closest<HTMLElement>(".add-found")!;
    expect(within(card).getByRole(role, { name })).toBeTruthy();
    expect(card.querySelectorAll("button, a")).toHaveLength(1);
  });

  it("adds, says so, and shows Requested", async () => {
    let relation: Person["relation"] = "NONE";
    const calls = server((c) => {
      if (c.url === "/v1/people/requests") { relation = "REQUESTED"; return json({ person: person(2, "rahul", { relation }) }); }
      return c.url.startsWith("/v1/people/find") ? json({ person: person(2, "rahul", { relation }) }) : json({ link: null });
    });
    const people = live();
    render(<People people={people} me={id(1)} onJoined={() => {}} />);
    await find("rahul");
    await userEvent.click(await screen.findByRole("button", { name: "Add @rahul" }));
    expect(await screen.findByText("Request sent to @rahul.")).toBe(document.activeElement);
    expect(await screen.findByText("Requested")).toBeTruthy();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ personId: id(2) });
    expect(people.reload).toHaveBeenCalled();
  });

  it("says nobody, keeps only the latest search, and reports too many attempts", async () => {
    let release: (r: Response) => void = () => {};
    server((c) => c.url.includes("slow") ? new Promise<Response>((r) => { release = r; })
      : c.url.includes("many") ? refusal("RATE_LIMITED", 429) : c.url.startsWith("/v1/people/find") ? refusal("RESOURCE_NOT_FOUND", 404) : json({ link: null }));
    render(<People people={live()} me={id(1)} onJoined={() => {}} />);
    await find("slow");
    await find("nobody");
    expect((await screen.findByText(/Nobody has the username/)).textContent).toContain("@nobody");
    await act(async () => release(json({ person: person(2, "slow") })));
    expect(screen.queryByText("@slow", { selector: ".handle" })).toBeNull();
    await find("many");
    expect((await screen.findByRole("alert")).textContent).toContain("Too many requests");
    await find("x");
    expect(screen.getByText(/at least 3/)).toBeTruthy();
  });
});

describe("requests, contacts and blocked", () => {
  const rahul = person(2, "rahul", { relation: "INCOMING", requestId: id(5) });
  const mei = person(3, "mei", { relation: "CONTACT", chatId: id(6) });
  const bo = person(4, "bo_x", { relation: "BLOCKED" });
  const full = {
    incoming: [{ requestId: id(5), person: rahul, createdAt: at }],
    outgoing: [{ requestId: id(7), person: person(8, "sent_to", { relation: "REQUESTED", requestId: id(7) }), createdAt: at }],
    invitations: [{ invitationId: id(9), groupId: GROUP, groupName: "Trip fund", person: mei, createdAt: at }],
    contacts: [mei], blocked: [bo],
    chats: [{ chatId: id(6), person: mei, open: true, unread: 2, lastSeq: "4", lastAt: at }],
  };
  const answer = (c: Call) => c.url === "/v1/me/invite-link" ? json({ link: null })
    : c.url.endsWith("/accept") && c.url.includes("group-invitations") ? json({ groupId: GROUP })
      : c.url.endsWith("/accept") ? json({ chatId: id(6) }) : json({ ok: true });
  const posts = (calls: Call[]) => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url}`);

  it("accepts, declines, cancels, joins and unblocks, saying what happened", async () => {
    const calls = server(answer);
    const onJoined = vi.fn();
    render(<People people={live(full)} me={id(1)} onJoined={onJoined} />);
    expect(screen.getByRole("button", { name: "mei name, 2 unread, @mei" })).toBeTruthy();
    await click("Show contacts as a list");
    expect(screen.getByText("Joining opens the chat. It moves no money.")).toBeTruthy();
    await click("Accept @rahul");
    expect(await screen.findByText("You and @rahul are now contacts.")).toBe(document.activeElement);
    await click("Decline @rahul");
    expect(await screen.findByText("Declined. @rahul is not told.")).toBeTruthy();
    await click("Cancel the request to @sent_to");
    await screen.findByText("Cancelled the request to @sent_to.");
    await click("Join Trip fund");
    await screen.findByText("You joined Trip fund.");
    expect(onJoined).toHaveBeenCalledWith(GROUP);
    await click("Unblock @bo_x");
    await screen.findByText(/Unblocked @bo_x/);
    expect(posts(calls)).toEqual([`POST /v1/people/requests/${id(5)}/accept`, `POST /v1/people/requests/${id(5)}/decline`,
      `DELETE /v1/people/requests/${id(7)}`, `POST /v1/group-invitations/${id(9)}/accept`, `DELETE /v1/people/blocks/${id(4)}`]);
  });

  it("asks once more in place before blocking or removing, and can be left", async () => {
    const calls = server(answer);
    const browser = vi.fn();
    vi.stubGlobal("confirm", browser);
    render(<People people={live({ contacts: [mei] })} me={id(1)} onJoined={() => {}} />);
    await click("mei name, @mei");
    await click("More for @mei: add to a group, remove, block");
    await click("Remove @mei");
    expect(document.activeElement!.textContent).toBe("Remove");
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove @mei" }));
    expect(posts(calls)).toEqual([]);
    await click("Block @mei");
    await click("Block");
    await screen.findByText("Blocked @mei.");
    await click("Remove @mei");
    await userEvent.click(within(screen.getByRole("group", { name: "Remove @mei" })).getByRole("button", { name: "Remove" }));
    await screen.findByText("Removed @mei.");
    expect(posts(calls)).toEqual([`POST /v1/people/blocks/${id(3)}`, `DELETE /v1/people/contacts/${id(3)}`]);
    expect(browser).not.toHaveBeenCalled();
  });

  it("shows names from strangers as text, with the username beside them", () => {
    server(answer);
    const hostile = person(2, "mallory", { displayName: "<img src=x onerror=alert(1)>\u202E", relation: "INCOMING", requestId: id(5) });
    const { container } = render(<People people={live({ incoming: [{ requestId: id(5), person: hostile, createdAt: at }] })} me={id(1)} onJoined={() => {}} />);
    // The only pictures are the glass orb's own.
    expect([...container.querySelectorAll("img")].filter((i) => !i.closest(".sky-you"))).toEqual([]);
    expect(container.querySelector(".comet bdi")!.textContent).toBe(hostile.displayName);
    expect(container.querySelector("bdi.who")!.textContent).toBe(hostile.displayName);
    expect(container.querySelector("bdi.handle")!.textContent).toBe("@mallory");
  });

  it("stops changes while offline and offers to read again after a failure", async () => {
    server(answer);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { rerender } = render(<People people={live(full)} me={id(1)} onJoined={() => {}} />);
    expect(screen.getByText(/You are offline/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Accept @rahul" }) as HTMLButtonElement).disabled).toBe(true);
    const failed = { ...live(), data: null, error: new Error("x") };
    rerender(<People people={failed} me={id(1)} onJoined={() => {}} />);
    await click("Try again");
    expect(failed.reload).toHaveBeenCalled();
  });
});

describe("the people stream", () => {
  it("starts from the first answer's cursor, reads again on change and hands on messages", async () => {
    server(() => json(data({ cursor: "41", unread: { messages: 1, requests: 2 } })));
    let handlers!: StreamHandlers<never>;
    const open = vi.fn(((_from: string, h: StreamHandlers<never>) => { handlers = h; return () => {}; }) as typeof openPeopleStream);
    const heard = vi.fn();
    let people!: PeopleLive;
    function Probe() { people = usePeople(open); return null; }
    render(<Probe />);
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    expect(open.mock.calls[0]![0]).toBe("41");
    people.listen(heard);
    act(() => handlers.onEvent({ seq: "42", kind: "MESSAGE", message: { seq: "42" }, occurredAt: at } as never));
    expect(heard).toHaveBeenCalledWith({ seq: "42" });
    await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBe(2));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("resumes after the cursor and drops what it has had", async () => {
    const event = (seq: string) => `id: ${seq}\ndata: ${JSON.stringify({ seq, kind: "CHANGE", message: null, occurredAt: at })}\n\n`;
    const headers: (string | undefined)[] = [];
    const got: string[] = [];
    const close = openPeopleStream("7", { onEvent: (e) => got.push(e.seq), onState: () => {}, onEnd: () => {} }, {
      minDelayMs: 5,
      fetch: (async (url: string, init: RequestInit) => {
        expect(url).toBe("/v1/people/events");
        headers.push((init.headers as Record<string, string>)["last-event-id"]);
        return new Response(headers.length === 1 ? event("7") + event("8") : "");
      }) as typeof fetch,
    });
    await vi.waitFor(() => expect(headers.length).toBeGreaterThan(1));
    close();
    expect(got).toEqual(["8"]);
    expect(headers.slice(0, 2)).toEqual(["7", "8"]);
  });
});

describe("a direct chat", () => {
  const mei = person(3, "mei", { relation: "CONTACT", chatId: id(6) });
  const message = (seq: string, text: string, sender = id(3)): ChatMessage => ({ id: id(Number(seq)), chatId: id(6), seq, senderId: sender, text, sentAt: at });
  const chats = (open = true) => ({ chats: [{ chatId: id(6), person: mei, open, unread: 1, lastSeq: "1", lastAt: at }] });

  it("shows messages as text, says they are not encrypted once, marks them read and adds live ones", async () => {
    const calls = server((c) => c.url.endsWith("/read") ? json({ ok: true })
      : json({ messages: [message("1", "<b>hi</b> https://x.example")], cursor: "1", open: true }));
    let hear!: (m: ChatMessage) => void;
    const people = { ...live(chats()), listen: (h: (m: ChatMessage) => void) => { hear = h; return () => {}; } };
    const { container } = render(<DirectChat chatId={id(6)} me={id(1)} people={people} />);
    expect(await screen.findByText("<b>hi</b> https://x.example")).toBeTruthy();
    expect(container.querySelector("ol b, ol a")).toBeNull();
    expect(screen.getAllByText(/not end-to-end encrypted/)).toHaveLength(1);
    await vi.waitFor(() => expect(calls.find((c) => c.url.endsWith("/read"))?.body).toEqual({ seq: "1" }));
    act(() => hear(message("2", "live one")));
    act(() => hear({ ...message("3", "another chat"), chatId: id(9) }));
    expect(screen.getByText("live one")).toBeTruthy();
    expect(screen.queryByText("another chat")).toBeNull();
  });

  it("closes with the exact sentence when the server refuses, keeping what was said", async () => {
    server((c) => c.url.endsWith("/read") ? json({ ok: true }) : c.method === "POST" ? refusal("CANNOT_MESSAGE", 403)
      : json({ messages: [message("1", "old words")], cursor: "1", open: true }));
    render(<DirectChat chatId={id(6)} me={id(1)} people={live(chats())} />);
    await screen.findByText("old words");
    await userEvent.type(screen.getByLabelText("Message"), "hello{Enter}");
    expect(await screen.findByText("You cannot message this person.", { selector: ".closed" })).toBeTruthy();
    expect(screen.queryByLabelText("Message")).toBeNull();
    expect(screen.getByText("old words")).toBeTruthy();
  });

  it("has no box when the chat is already closed", async () => {
    server((c) => (c.url.endsWith("/read") ? json({ ok: true }) : json({ messages: [], cursor: "0", open: false })));
    render(<DirectChat chatId={id(6)} me={id(1)} people={live(chats(false))} />);
    expect(screen.getByText("You cannot message this person.")).toBeTruthy();
    expect(screen.queryByLabelText("Message")).toBeNull();
    await screen.findByText("No messages yet.");
  });
});

describe("the invite link", () => {
  it("is created, copied and revoked, with its expiry", async () => {
    const link = { expiresAt: "2026-12-30T10:00:00.000Z", used: 0, maxUses: 20 };
    const calls = server((c) => c.method === "GET" ? json({ link: null }) : c.method === "POST" ? json({ ...link, token: "k".repeat(43) }) : json({ ok: true }));
    const user = userEvent.setup();
    render(<InviteLink />);
    await user.click(await screen.findByRole("button", { name: "Create invite link" }));
    expect((screen.getByLabelText("Your invite link") as HTMLInputElement).value).toBe(`${location.origin}/#/invite/${"k".repeat(43)}`);
    expect(screen.getByText(/Your link works until/).textContent).toContain("2026");
    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(await navigator.clipboard.readText()).toContain("#/invite/");
    await user.click(screen.getByRole("button", { name: "Revoke the invite link" }));
    await user.click(screen.getByRole("button", { name: "Revoke the link" }));
    expect(await screen.findByRole("button", { name: "Create invite link" })).toBeTruthy();
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST", "DELETE"]);
  });

  it("offers Add to someone signed in, and reads a dead link as dead", async () => {
    const calls = server((c) => c.method === "GET" ? json({ person: person(2, "asha") }) : json({ person: person(2, "asha", { relation: "REQUESTED" }) }));
    render(<InvitedBy token={"t".repeat(43)} onChanged={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: "Add @asha" }));
    expect(await screen.findByText(/Request sent/)).toBeTruthy();
    expect(calls[1]!.url).toBe(`/v1/invite-links/${"t".repeat(43)}/request`);
    cleanup();
    server(() => refusal("RESOURCE_NOT_FOUND", 404));
    render(<InvitedBy token={"u".repeat(43)} onChanged={() => {}} />);
    expect(await screen.findByRole("heading", { name: "This invite link no longer works" })).toBeTruthy();
  });
});

describe("the photo", () => {
  const profile = { userId: id(1), username: "sam", displayName: "Sam", photo: null };
  const file = (type: string, size = 10) => new File([new Uint8Array(size)], "p", { type });
  const canvas = (encoded: string) => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ fillRect: vi.fn(), drawImage: vi.fn() } as never);
    return vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(`data:image/jpeg;base64,${encoded}`);
  };

  it("refuses what is no picture or too big, in words", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => { throw new Error("bad"); }));
    render(<ProfilePhoto profile={profile} onSaved={() => {}} />);
    const input = screen.getByLabelText("Add a photo");
    fireEvent.change(input, { target: { files: [file("text/plain")] } });
    expect((await screen.findByRole("alert")).textContent).toContain("not a picture");
    fireEvent.change(input, { target: { files: [file("image/png")] } });
    expect((await screen.findByRole("alert")).textContent).toContain("not a picture");
    fireEvent.change(input, { target: { files: [file("image/png", 16 * 1024 * 1024)] } });
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toContain("too big"));
  });

  it("re-encodes in a canvas, sends that and not the file, and can be removed", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 800, height: 600 })));
    const encode = canvas("QUJD");
    const onSaved = vi.fn();
    const calls = server((c) => json({ ...profile, photo: c.method === "POST" ? 1 : null }));
    const { rerender } = render(<ProfilePhoto profile={profile} onSaved={onSaved} />);
    await userEvent.upload(screen.getByLabelText("Add a photo"), file("image/png"));
    expect(await screen.findByRole("img", { name: "Preview of your new photo" })).toBe(document.activeElement);
    fireEvent.change(screen.getByRole("slider", { name: "Zoom" }), { target: { value: "2" } });
    await click("Save photo");
    await screen.findByText("Your photo is saved.");
    expect(encode).toHaveBeenCalledWith("image/jpeg", 0.9);
    expect(calls[0]!.body).toEqual({ image: "QUJD" });
    rerender(<ProfilePhoto profile={{ ...profile, photo: 1 }} onSaved={onSaved} />);
    await click("Remove photo");
    await click("Remove it");
    await screen.findByText("Your photo is removed.");
    expect(calls[1]!.method).toBe("DELETE");
  });
});

describe("the app around a chat", () => {
  const mei = person(3, "mei", { relation: "CONTACT", chatId: id(6) });
  const signedIn = (c: Call) => c.url === "/v1/auth/session" ? json({ user: { id: id(1), displayName: "Ada", username: "ada" }, expiresAt: "2027-01-01T00:00:00.000Z" })
    : c.url === "/v1/groups" ? json({ groups: [] })
      : c.url === "/v1/people" ? json(data({ contacts: [mei], chats: [{ chatId: id(6), person: mei, open: true, unread: 0, lastSeq: "1", lastAt: at }] }))
        : c.url.startsWith(`/v1/chats/${id(6)}/messages`) ? json({ messages: [{ id: id(1), chatId: id(6), seq: "1", senderId: id(3), text: "hi there", sentAt: at }], cursor: "1", open: true })
          : c.url.endsWith("/read") ? json({ ok: true }) : refusal("CAPABILITY_UNAVAILABLE", 503);

  // Browsers answer scrollIntoView with a promise; jsdom has none, which hid an effect that returned it.
  it("mounts and leaves a direct chat where scrolling returns a value", async () => {
    Element.prototype.scrollIntoView = () => Promise.resolve() as never;
    try {
      server(signedIn);
      location.hash = `#/people/chat/${id(6)}`;
      render(<StrictMode><App /></StrictMode>);
      expect(await screen.findByText("hi there")).toBeTruthy();
      act(() => { location.hash = "#/people"; dispatchEvent(new HashChangeEvent("hashchange")); });
      expect(await screen.findByRole("heading", { name: "Contacts" })).toBeTruthy();
      expect(screen.queryByText(/could not be shown/)).toBeNull();
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("keeps one group stream open while the tabs change", async () => {
    const calls = server((c) => (c.url.includes("/events") ? new Response(new ReadableStream()) : signedIn(c)));
    const streams = () => calls.filter((c) => c.url.startsWith(`/v1/groups/${GROUP}/events`)).length;
    location.hash = `#/g/${GROUP}/map`;
    render(<App />);
    await vi.waitFor(() => expect(streams()).toBe(1));
    for (const tab of ["chat", "activity", "members", "map"]) {
      await act(async () => { location.hash = `#/g/${GROUP}/${tab}`; dispatchEvent(new HashChangeEvent("hashchange")); });
    }
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(streams()).toBe(1);
  });

  it("forgets the address on sign-out, so the next person does not land on it", async () => {
    server((c) => (c.url === "/v1/auth/logout" ? json({ ok: true }) : signedIn(c)));
    location.hash = `#/people/chat/${id(6)}`;
    render(<App />);
    await screen.findByText("hi there");
    await click("You, your account");
    await click(/Sign out/);
    await screen.findByRole("button", { name: /Sign in with passkey/ });
    expect(location.hash).toBe("");
  });

  it("keeps the top bar when one screen fails, and recovers on another", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    Element.prototype.scrollIntoView = () => { throw new Error("boom"); };
    try {
      server(signedIn);
      location.hash = `#/people/chat/${id(6)}`;
      render(<App />);
      expect((await screen.findByRole("alert")).textContent).toContain("This screen could not be shown.");
      expect(screen.getByRole("link", { name: "Sync" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "You, your account" })).toBeTruthy();
      act(() => { location.hash = "#/people"; dispatchEvent(new HashChangeEvent("hashchange")); });
      expect(await screen.findByRole("heading", { name: "Contacts" })).toBeTruthy();
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });
});

describe("invitations that run out", () => {
  const mei = person(3, "mei", { relation: "CONTACT", chatId: id(6) });
  const invitation = (expiresAt: string) => ({ invitationId: id(9), groupId: GROUP, groupName: "Trip fund", person: mei, createdAt: at, expiresAt });

  it("says until when it is open, and offers nothing once it has run out", () => {
    server(() => json({ link: null }));
    const { rerender } = render(<People people={live({ invitations: [invitation("2099-01-02T12:00:00.000Z")] })} me={id(1)} onJoined={() => {}} />);
    const day = screen.getByText("Open until 2 January.");
    expect(day.getAttribute("title")).toBe("2099-01-02 12:00:00 UTC");
    rerender(<People people={live({ invitations: [invitation("2020-01-01T00:00:00.000Z")] })} me={id(1)} onJoined={() => {}} />);
    expect(screen.getByText(/It has run out/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Join Trip fund" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says so in plain words when it ended meanwhile, and reads the list again", async () => {
    server((c) => (c.method === "GET" ? json({ link: null }) : refusal("RESOURCE_NOT_FOUND", 404)));
    const people = live({ invitations: [invitation("2099-01-02T03:04:05.000Z")], sentInvitations: [invitation("2099-01-02T03:04:05.000Z")] });
    render(<People people={people} me={id(1)} onJoined={() => {}} />);
    await click("Join Trip fund");
    expect(await screen.findByText(/no longer open/)).toBeTruthy();
    expect(people.reload).toHaveBeenCalled();
    cleanup();
    render(<AddPeople groupId={GROUP} members={[]} people={people} />);
    await click("Withdraw the invitation to @mei");
    expect(await screen.findByText(/no longer open/)).toBeTruthy();
  });
});

describe("text the server refuses", () => {
  const hidden = "abc\u202Edef";

  it("says why before sending a message, and keeps what was typed", async () => {
    const calls = server(() => json({}));
    render(<Chat groupId={GROUP} events={[]} names={() => "A"} me="me" onPosted={() => {}} />);
    const box = screen.getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: hidden } });
    await click("Send");
    expect(screen.getByRole("alert").textContent).toContain("text-direction character");
    expect(box.value).toBe(hidden);
    expect(calls).toHaveLength(0);
    fireEvent.change(box, { target: { value: "abc\ndef \u{1F469}\u200D\u{1F4BB}" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why for a display name at sign-up", async () => {
    server(() => json({ status: "AVAILABLE" }));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    await userEvent.type(await screen.findByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(said()).toBe("@sam is available."));
    await click("Continue");
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: hidden } });
    expect(screen.getByText(/text-direction character/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create passkey" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Display name") as HTMLInputElement).value).toBe(hidden);
  });
});

describe("a cursor that is too old", () => {
  const ended = `event: end\ndata: ${JSON.stringify({ code: "CURSOR_EXPIRED" })}\n\n`;

  it("stops the stream and hands over, however the server says it", async () => {
    for (const answer of [() => new Response(ended), () => refusal("CURSOR_EXPIRED", 410)]) {
      const fetched = vi.fn(async () => answer());
      const onExpired = vi.fn();
      openPeopleStream("7", { onEvent: () => {}, onState: () => {}, onEnd: () => {}, onExpired }, { minDelayMs: 1, fetch: fetched as never });
      await vi.waitFor(() => expect(onExpired).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 30));
      expect(fetched).toHaveBeenCalledTimes(1);
    }
  });

  it("reads the list again and opens a new stream from the new cursor", async () => {
    let reads = 0;
    server(() => json(data({ cursor: reads++ ? "90" : "41" })));
    const opened: { from: string; handlers: StreamHandlers<never> }[] = [];
    const open = ((from: string, handlers: StreamHandlers<never>) => { opened.push({ from, handlers }); return () => {}; }) as typeof openPeopleStream;
    function Probe() { usePeople(open); return null; }
    render(<Probe />);
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    act(() => opened[0]!.handlers.onExpired!());
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[1]!.from).toBe("90");
  });

  it("neither loses nor doubles a chat's messages across the reload", async () => {
    const mei = person(3, "mei", { relation: "CONTACT", chatId: id(6) });
    const message = (seq: string): ChatMessage => ({ id: id(Number(seq)), chatId: id(6), seq, senderId: id(3), text: `message ${seq}`, sentAt: at });
    const chats = (lastSeq: string) => ({ chats: [{ chatId: id(6), person: mei, open: true, unread: 0, lastSeq, lastAt: at }] });
    let kept = [message("1")];
    const calls = server((c) => {
      if (c.url.endsWith("/read")) return json({ ok: true });
      const after = Number(new URL(c.url, "http://x").searchParams.get("after"));
      return json({ messages: kept.filter((m) => Number(m.seq) > after), cursor: "9", open: true });
    });
    const { rerender } = render(<DirectChat chatId={id(6)} me={id(1)} people={live(chats("1"))} />);
    await screen.findByText("message 1");
    kept = [message("1"), message("2"), message("3")];
    rerender(<DirectChat chatId={id(6)} me={id(1)} people={live(chats("3"))} />);
    await screen.findByText("message 3");
    expect(screen.getAllByText(/^message /).map((n) => n.textContent)).toEqual(["message 1", "message 2", "message 3"]);
    expect(calls.filter((c) => c.url.includes("/messages")).at(-1)!.url).toContain("after=1");
  });
});

describe("a photo with metadata", () => {
  const strip = (bytes: Buffer): Buffer => Buffer.from(withoutMetadata(bytes.toString("latin1")), "latin1");
  const passes = (bytes: Buffer): boolean => { try { readImage(bytes.toString("base64")); return true; } catch { return false; } };

  it("loses a JPEG's EXIF, IPTC and comment segments, after which the server's own check takes it", () => {
    const plain = jpeg();
    const marked = Buffer.concat([plain.subarray(0, 2), segment(0xe1, Buffer.from("Exif\0\0here")), segment(0xed, Buffer.from("iptc")),
      segment(0xfe, Buffer.from("note")), plain.subarray(2)]);
    expect(passes(marked)).toBe(false);
    expect(strip(marked).equals(plain)).toBe(true);
    expect(passes(strip(marked))).toBe(true);
  });

  it("loses a PNG's text and EXIF blocks in the same way", () => {
    const marked = png(256, 256, [textChunk("home"), pngChunk("eXIf", Buffer.from("MM")), pngChunk("iTXt", Buffer.from("x")), pngChunk("zTXt", Buffer.from("y"))]);
    expect(passes(marked)).toBe(false);
    expect(strip(marked).equals(png())).toBe(true);
    expect(passes(strip(marked))).toBe(true);
  });
});

describe("a name this address has to wait for", () => {
  it("is said in plain words while typing, and keeps what was typed", async () => {
    server(() => json({ status: "WAIT" }));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    await userEvent.type(await screen.findByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(said()).toBe("You can use @sam again in a few minutes. Or pick another."));
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Username") as HTMLInputElement).value).toBe("sam");
  });

  it("is said when sign-up is refused for it, back on the first step with both names kept", async () => {
    server((c) => (c.url.includes("/usernames/") ? json({ status: "AVAILABLE" }) : refusal("USERNAME_WAIT", 409)));
    render(<Auth notice={null} onSignedIn={() => {}} />);
    await userEvent.type(await screen.findByLabelText("Username"), "sam");
    await vi.waitFor(() => expect(said()).toBe("@sam is available."));
    await click("Continue");
    await userEvent.type(screen.getByLabelText("Display name"), "Sam");
    await click("Create passkey");
    await vi.waitFor(() => expect(said()).toContain("again in a few minutes"));
    expect((screen.getByLabelText("Username") as HTMLInputElement).value).toBe("sam");
    await click("Continue").catch(() => {});
    expect(said()).toContain("again in a few minutes");
  });
});

describe("a live message during the first read", () => {
  it("does not make the next read skip the history", async () => {
    const mei = person(3, "mei", { relation: "CONTACT", chatId: id(6) });
    const message = (seq: string): ChatMessage => ({ id: id(Number(seq)), chatId: id(6), seq, senderId: id(3), text: `message ${seq}`, sentAt: at });
    const chats = (lastSeq: string) => ({ chats: [{ chatId: id(6), person: mei, open: true, unread: 0, lastSeq, lastAt: at }] });
    const kept = [message("1"), message("2"), message("3")];
    const held: (() => void)[] = [];
    server((c) => {
      if (c.url.endsWith("/read")) return json({ ok: true });
      const after = Number(new URL(c.url, "http://x").searchParams.get("after"));
      return new Promise<Response>((resolve) => held.push(() => resolve(json({ messages: kept.filter((m) => Number(m.seq) > after), cursor: "9", open: true }))));
    });
    let push: (m: ChatMessage) => void = () => {};
    const people = (lastSeq: string): PeopleLive => ({ ...live(chats(lastSeq)), listen: (heard) => { push = heard; return () => {}; } });
    const first = people("2");
    const { rerender } = render(<DirectChat chatId={id(6)} me={id(1)} people={first} />);
    act(() => push(message("3")));
    rerender(<DirectChat chatId={id(6)} me={id(1)} people={{ ...first, data: data(chats("3")) }} />);
    await act(async () => held.forEach((answer) => answer()));
    await screen.findByText("message 1");
    expect(screen.getAllByText(/^message /).map((n) => n.textContent)).toEqual(["message 1", "message 2", "message 3"]);
  });
});
