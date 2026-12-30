// @vitest-environment jsdom
/** Starting a group, a question to a screen: nothing is made before "Create group", once after, and each invitation goes once. FIXTURE answers. */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, parseRoute } from "../src/App.tsx";
import { rememberGroups } from "../src/lib/group-look.ts";
import { Chat } from "../src/views/Chat.tsx";
import { clearOperations } from "../src/lib/operations.ts";
import { json, refusal } from "./helpers.ts";

const id = (c: string): string => `${c.repeat(8)}-1111-4111-8111-${c.repeat(12)}`;
const ME = id("1"), MADE = id("2"), BO = id("3"), CY = id("4");
const made = { id: MADE, chainGroupId: "ab".repeat(32), name: "Flat", createdBy: ME };
const person = (userId: string, displayName: string) => ({ userId, username: displayName.toLowerCase(), displayName, photo: null, relation: "CONTACT", requestId: null, chatId: userId });
const bo = person(BO, "Bo"), cy = person(CY, "Cy");
const empty = { contacts: [], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "1" };

type Answer = () => Response | Promise<Response>;
function server(over: Record<string, Answer> = {}, contacts: unknown[] = [bo, cy]) {
  const calls: { path: string; body: unknown; key: string | undefined }[] = [];
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = `${init.method ?? "GET"} ${url.split("?")[0]}`;
    const body = init.body ? JSON.parse(init.body as string) as { personId?: string } : null;
    calls.push({ path, body, key: (init.headers as Record<string, string> | undefined)?.["idempotency-key"] });
    const answer = over[`${path} ${body?.personId}`] ?? over[path];
    if (answer) return answer();
    if (path === "GET /v1/auth/session") return json({ user: { id: ME, displayName: "Ada", username: "ada" }, expiresAt: "2099-01-01T00:00:00.000Z" });
    if (path === "GET /v1/groups") return json({ groups: [] });
    if (path === "GET /v1/people") return json({ ...empty, contacts, sentInvitations: sent });
    if (path === "POST /v1/groups") return json(made);
    if (path === `GET /v1/groups/${MADE}`) return json({ group: made, members: [{ userId: ME, displayName: "Ada", role: "CREATOR", smartAccount: null }] });
    if (path === `POST /v1/groups/${MADE}/invitations`) {
      sent.push({ invitationId: id("9"), groupId: MADE, groupName: "Flat", person: body!.personId === BO ? bo : cy, createdAt: "2026-12-25T10:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" });
      return json({ invitationId: id("9") });
    }
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  return {
    calls,
    posts: (path: string | RegExp) => calls.filter((c) => c.path.startsWith("POST ") && (typeof path === "string" ? c.path === `POST ${path}` : path.test(c.path))),
    /** Everything that changes something: nothing at all before the group is created. */
    writes: () => calls.filter((c) => !c.path.startsWith("GET ")),
  };
}
const open = async (hash = "#/new") => {
  location.hash = hash;
  render(<App />);
  await screen.findByRole("button", { name: "You, your account" });
};
const heading = (name: string) => screen.findByRole("heading", { level: 1, name });
const user = () => userEvent.setup();
const nameIt = async (name = "Flat") => {
  await user().type(await screen.findByRole("textbox", { name: "Name your group" }), `${name}{Enter}`);
  await heading("What will it hold?");
};
const choose = (name: string) => user().click(screen.getByRole("radio", { name }));
const createButton = () => screen.getByRole("button", { name: "Create group" }) as HTMLButtonElement;
const create = async (mode = "XLM") => { await nameIt(); await choose(mode); await user().click(createButton()); await heading("Add people"); };

afterEach(() => { cleanup(); clearOperations(); vi.unstubAllGlobals(); location.hash = ""; history.replaceState(null, ""); sessionStorage.clear(); localStorage.clear(); });

describe("a name kept for Sync", () => {
  it("is said at the name, which takes the focus, and another name goes through", async () => {
    let refusals = 1;
    const s = server({ "POST /v1/groups": () => (refusals-- > 0 ? refusal("GROUP_NAME_RESERVED", 400) : json(made)) });
    await open();
    await nameIt("Sync Support");
    await choose("XLM");
    await user().click(createButton());
    const field = await screen.findByRole("textbox", { name: "Name your group" }) as HTMLInputElement;
    const next = () => screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(screen.getByText("This name is kept for Sync. Please choose another.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(field.value).toBe("Sync Support");
    expect(next().disabled).toBe(true);
    await user().clear(field);
    await user().type(field, "Flat{Enter}");
    expect(screen.queryByText("This name is kept for Sync. Please choose another.")).toBeNull();
    await heading("What will it hold?");
    await user().click(createButton());
    await heading("Add people");
    expect(s.posts("/v1/groups").map((c) => (c.body as unknown as { name: string }).name)).toEqual(["Sync Support", "Flat"]);
  });
});

describe("the way in", () => {
  it("has its own address, with the group's id once there is one", () => {
    expect(parseRoute("#/new")).toEqual({ view: "new", groupId: null });
    expect(parseRoute(`#/new/${MADE}`)).toEqual({ view: "new", groupId: MADE });
    expect(parseRoute("#/new/nonsense")).toEqual({ view: "new", groupId: null });
  });

  it("is the plus beside Groups, and starts at the name", async () => {
    const s = server();
    await open("#/");
    await user().click(screen.getByRole("link", { name: "Start a new group" }));
    const field = await screen.findByRole("textbox", { name: "Name your group" });
    expect(document.activeElement).toBe(field);
    expect(document.body.textContent).toContain("Step 1 of 3");
    expect(s.writes()).toEqual([]);
  });

  it("carries a name typed on the home page on to the second question", async () => {
    const s = server();
    await open("#/");
    await user().type(screen.getByLabelText("Name a new group"), "Trip{Enter}");
    const title = await heading("What will it hold?");
    expect(document.activeElement).toBe(title);
    expect(document.body.textContent).toContain("Trip");
    await user().click(screen.getByRole("button", { name: "Back" }));
    expect((screen.getByRole("textbox", { name: "Name your group" }) as HTMLInputElement).value).toBe("Trip");
    expect(s.writes()).toEqual([]);
  });
});

describe("the name and what it holds", () => {
  it("refuses a name that is not one plain line, and keeps it to 80 characters", async () => {
    server();
    await open();
    const field = await screen.findByRole("textbox", { name: "Name your group" }) as HTMLInputElement;
    const next = () => screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
    expect(field.maxLength).toBe(80);
    expect(next().disabled).toBe(true);
    await user().type(field, "   {Enter}");
    expect(next().disabled).toBe(true);
    await user().clear(field);
    await user().type(field, "Fund\u202e{Enter}");
    expect(screen.getByText(/hidden control/)).toBeTruthy();
    expect(next().disabled).toBe(true);
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("offers three radio choices, none chosen, and says the choice is for good", async () => {
    server();
    await open();
    await nameIt();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.getAllByRole("radio").some((r) => (r as HTMLInputElement).checked)).toBe(false);
    expect(document.body.textContent).toContain("You can’t change this later.");
    expect(createButton().disabled).toBe(true);
    // The test option of adding one coin at a price stays on the set-up page.
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("goes back keeping what was entered, and Back, Close and Escape make nothing", async () => {
    const s = server();
    await open();
    await nameIt();
    await choose("USDC");
    await user().click(screen.getByRole("button", { name: "Back" }));
    await user().click(await screen.findByRole("button", { name: "Continue" }));
    expect((screen.getByRole("radio", { name: "USDC" }) as HTMLInputElement).checked).toBe(true);
    await user().keyboard("{Escape}");
    await screen.findByRole("heading", { name: "Choose a chat, or start a group" });
    await user().click(screen.getByRole("link", { name: "Start a new group" }));
    await user().type(await screen.findByRole("textbox", { name: "Name your group" }), "Flat{Enter}");
    await user().click(await screen.findByRole("button", { name: "Close" }));
    await screen.findByRole("heading", { name: "Choose a chat, or start a group" });
    await user().click(screen.getByRole("link", { name: "Start a new group" }));
    await screen.findByRole("textbox", { name: "Name your group" });
    await user().keyboard("{Escape}");
    await screen.findByRole("heading", { name: "Choose a chat, or start a group" });
    expect(s.writes()).toEqual([]);
  });
});

describe("creating", () => {
  it.each([["USDC", "USDC_ONLY"], ["XLM", "XLM_ONLY"], ["USDC + XLM", "MIXED"]])("makes only the group and remembers the choice of %s", async (label, mode) => {
    const s = server();
    await open();
    await create(label);
    expect(s.writes().map((c) => [c.path, c.body])).toEqual([["POST /v1/groups", { name: "Flat", holds: mode }]]);
    expect(JSON.parse(localStorage.getItem(`sync.asset-setup:${MADE}`)!)).toEqual({ mode });
    expect(location.hash).toBe(`#/new/${MADE}`);
    // There is no way back to creating.
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("makes one group however often it is pressed", async () => {
    let answer!: (r: Response) => void;
    const s = server({ "POST /v1/groups": () => new Promise<Response>((r) => { answer = r; }) });
    await open();
    await nameIt();
    await choose("XLM");
    const button = createButton();
    await user().dblClick(button);
    await user().click(button);
    expect(s.posts("/v1/groups")).toHaveLength(1);
    expect((screen.getByRole("button", { name: "Back" }) as HTMLButtonElement).disabled).toBe(true);
    await user().keyboard("{Escape}");
    answer(json(made));
    await heading("Add people");
    expect(s.posts("/v1/groups")).toHaveLength(1);
  });

  it("after a lost answer keeps the choices as they were, and asks again with the same key", async () => {
    let lost = true;
    const s = server({ "POST /v1/groups": () => (lost ? refusal("INTERNAL", 500) : json(made)) });
    await open();
    await nameIt();
    await choose("XLM");
    await user().click(createButton());
    expect((await screen.findByRole("alert")).textContent).toContain("Creating the group");
    lost = false;
    // The group may be there already, so what is asked cannot be changed: a different request would make a second one.
    await choose("USDC");
    expect((screen.getByRole("radio", { name: "XLM" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("button", { name: "Back" }) as HTMLButtonElement).disabled).toBe(true);
    await user().click(createButton());
    await heading("Add people");
    const [first, second] = s.posts("/v1/groups");
    expect(second!.key).toBe(first!.key);
    expect(second!.body).toEqual(first!.body);
    expect(JSON.parse(localStorage.getItem(`sync.asset-setup:${MADE}`)!)).toEqual({ mode: "XLM_ONLY" });
  });

  it("keeps the key of a lost answer for the tab, so that a reload asks the same thing again", async () => {
    let lost = true;
    const s = server({ "POST /v1/groups": () => (lost ? refusal("INTERNAL", 500) : json(made)) });
    await open();
    await nameIt();
    await choose("XLM");
    await user().click(createButton());
    await screen.findByRole("alert");
    const first = s.posts("/v1/groups")[0]!;
    expect(Object.values(JSON.parse(sessionStorage.getItem("sync.new-group")!) as Record<string, string>)).toEqual([first.key]);
    // After a reload only the tab's storage is left.
    cleanup();
    lost = false;
    await open();
    await create("XLM");
    expect(s.posts("/v1/groups")[1]!.key).toBe(first.key);
    expect(sessionStorage.getItem("sync.new-group")).toBeNull();
  });

  it("uses the key the tab kept from before the page was loaded", async () => {
    sessionStorage.setItem("sync.new-group", JSON.stringify({ [JSON.stringify({ name: "Flat", holds: "XLM_ONLY" })]: "kept-from-before-the-reload" }));
    const s = server();
    await open();
    await create("XLM");
    expect(s.posts("/v1/groups")[0]!.key).toBe("kept-from-before-the-reload");
    expect(sessionStorage.getItem("sync.new-group")).toBeNull();
  });

  it("lets the choices be changed after a definite refusal", async () => {
    let refused = true;
    const s = server({ "POST /v1/groups": () => (refused ? refusal("RATE_LIMITED", 429) : json(made)) });
    await open();
    await nameIt();
    await choose("XLM");
    await user().click(createButton());
    expect((await screen.findByRole("alert")).textContent).toContain("Creating the group");
    refused = false;
    await choose("USDC");
    expect((screen.getByRole("radio", { name: "USDC" }) as HTMLInputElement).checked).toBe(true);
    await user().click(createButton());
    await heading("Add people");
    const [first, second] = s.posts("/v1/groups");
    expect(second!.key).not.toBe(first!.key);
    expect(second!.body).toEqual({ name: "Flat", holds: "USDC_ONLY" });
  });

  it("uses the same key when somebody leaves while it is being made and asks for it again", async () => {
    let first = true;
    const s = server({ "POST /v1/groups": () => (first ? new Promise<Response>(() => {}) : json(made)) });
    await open();
    await nameIt("Away");
    await choose("XLM");
    await user().click(createButton());
    first = false;
    location.hash = "#/";
    await screen.findByRole("heading", { name: "Choose a chat, or start a group" });
    await user().click(screen.getByRole("link", { name: "Start a new group" }));
    await nameIt("Away");
    await choose("XLM");
    await user().click(createButton());
    await heading("Add people");
    const posts = s.posts("/v1/groups");
    expect(posts).toHaveLength(2);
    expect(posts[1]!.key).toBe(posts[0]!.key);
  });

  it("colours the orb by what is chosen", async () => {
    server();
    await open();
    await nameIt();
    const shown = () => document.querySelector(".new-pot img:not(.orb-was)")!.getAttribute("src")!;
    expect(shown()).toContain("halo");
    for (const [label, look] of [["USDC", "abyss"], ["XLM", "silver"], ["USDC + XLM", "violet"]]) {
      await choose(label!);
      // The colour comes as the coin's light arrives.
      await waitFor(() => expect(shown()).toContain(look), { timeout: 2000 });
    }
    // Only the chosen coins are marked: the others stay behind with the cards on the next screen.
    expect([...document.querySelectorAll(".new-fly[data-on]")].map((c) => c.getAttribute("data-coin"))).toEqual(["USDC", "XLM"]);
  });

  it("makes no second group when the page is loaded again", async () => {
    const s = server();
    await open(`#/new/${MADE}`);
    await heading("Add people");
    expect(s.writes()).toEqual([]);
  });
});

describe("adding people", () => {
  const face = (name: string) => screen.findByRole("button", { name: new RegExp(`^${name}`) }) as Promise<HTMLButtonElement>;

  it("sends one invitation to each chosen contact and then opens the chat", async () => {
    const s = server();
    await open();
    await create();
    expect((await face("Bo")).getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByRole("button", { name: "Invite" }) as HTMLButtonElement).disabled).toBe(true);
    await user().click(await face("Bo"));
    await user().click(await face("Cy"));
    await user().dblClick(screen.getByRole("button", { name: "Invite 2 people" }));
    await waitFor(async () => expect((await face("Cy")).textContent).toContain("Invited"));
    expect((await face("Bo")).disabled).toBe(true);
    await waitFor(() => expect(location.hash).toBe(`#/g/${MADE}/chat`), { timeout: 3000 });
    expect(s.posts(/invitations$/).map((c) => c.body)).toEqual([{ personId: BO }, { personId: CY }]);
    expect(s.posts("/v1/groups")).toHaveLength(1);
    expect(s.posts(/asset-vault/)).toHaveLength(0);
  });

  it("shows which failed, and tries only that one again", async () => {
    let down = true;
    const failing: Answer = () => (down ? refusal("INTERNAL", 500) : json({ invitationId: id("8") }));
    const s = server({ [`POST /v1/groups/${MADE}/invitations ${CY}`]: failing });
    await open();
    await create();
    await user().click(await face("Bo"));
    await user().click(await face("Cy"));
    await user().click(screen.getByRole("button", { name: "Invite 2 people" }));
    await waitFor(async () => expect((await face("Cy")).textContent).toContain("Not sent"));
    expect((await face("Bo")).textContent).toContain("Invited");
    expect(screen.getByRole("alert").textContent).toContain("Inviting @cy");
    expect(location.hash).toBe(`#/new/${MADE}`);
    expect(screen.getByRole("button", { name: "Open chat" })).toBeTruthy();
    down = false;
    await user().click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(async () => expect((await face("Cy")).textContent).toContain("Invited"));
    const posts = s.posts(/invitations$/);
    expect(posts.map((c) => (c.body as { personId: string }).personId)).toEqual([BO, CY, CY]);
    expect(posts[2]!.key).toBe(posts[1]!.key);
  });

  it("skips without inviting anyone", async () => {
    const s = server();
    await open();
    await create();
    await user().click(await face("Bo"));
    await user().click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(location.hash).toBe(`#/g/${MADE}/chat`));
    expect(s.posts(/invitations$/)).toHaveLength(0);
  });

  it("points to adding people when there are no contacts", async () => {
    server({}, []);
    await open();
    await create();
    expect((await screen.findByRole("link", { name: "Add people or get your invite link" })).getAttribute("href")).toBe("#/people");
    expect(within(screen.getByRole("main")).queryByRole("button", { name: /Invite/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Skip" })).toBeTruthy();
  });
});

describe("the group afterwards", () => {
  const mine = { ...made, holds: "MIXED" };
  const joined = { seq: "1", groupId: MADE, kind: "MEMBER_JOINED", actor: ME, payload: { userId: ME, role: "CREATOR" }, occurredAt: "2026-12-25T10:00:00.000Z" };

  it("is coloured in the list by what the server says it holds, for any member", async () => {
    server({ "GET /v1/groups": () => json({ groups: [mine] }) });
    await open("#/");
    const row = await screen.findByRole("link", { name: /Flat/ });
    await waitFor(() => expect(row.querySelector("img")!.getAttribute("src")).toContain("violet"));
  });

  it("says in its chat what it holds and who has not joined yet", async () => {
    const asked = { invitationId: id("9"), groupId: MADE, groupName: "Flat", person: bo, createdAt: "2026-12-25T10:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" };
    server({
      "GET /v1/people": () => json({ ...empty, sentInvitations: [asked] }),
      [`GET /v1/groups/${MADE}`]: () => json({ group: mine, members: [{ userId: ME, displayName: "Ada", role: "CREATOR", smartAccount: null }] }),
      [`GET /v1/groups/${MADE}/events`]: () => json({ events: [joined], next: "1" }),
    });
    await open(`#/g/${MADE}/chat`);
    const log = await screen.findByRole("log");
    await waitFor(() => expect(log.textContent).toContain("Invited Bo. Waiting for them to accept."));
  });

  it("opens its chat with who started it and the coins", () => {
    rememberGroups([{ id: MADE, holds: "MIXED" }]);
    render(<Chat groupId={MADE} events={[joined as never]} names={() => "Ada"} me={ME} onPosted={() => {}} />);
    expect(screen.getByRole("log").textContent).toContain("You started the group. It holds USDC and XLM.");
  });
});

describe("the set-up of a group made with a choice", () => {
  const mine = { ...made, holds: "XLM_ONLY" };
  const members = [{ userId: ME, displayName: "Ada", role: "CREATOR", smartAccount: null }];
  const notStarted = { groupId: MADE, status: "NOT_STARTED", mode: null, baseAsset: null, interfaceVersion: null, registryVersion: null, assets: [], founders: [],
    contracts: [], newDepositsEnabled: true, pricedDepositAllowed: false, pricedDepositDeployed: false };
  const over = (as: typeof members) => ({
    [`GET /v1/groups/${MADE}`]: () => json({ group: mine, members: as }),
    [`GET /v1/groups/${MADE}/asset-vault`]: () => json(notStarted),
    [`POST /v1/groups/${MADE}/holds`]: () => json({ ...mine, holds: "MIXED" }),
  });

  it("starts from the stored choice on a browser that never made it, and stores a new pick", async () => {
    // The coins are asked once everyone has a wallet and the maker has said they are all here.
    const s = server(over([{ ...members[0]!, smartAccount: `C${"A".repeat(55)}` as never }]));
    await open(`#/g/${MADE}/vault`);
    await userEvent.click(await screen.findByRole("button", { name: "Set up the group" }));
    await userEvent.click(await screen.findByRole("button", { name: "Yes, that's everyone" }));
    await userEvent.click(await screen.findByRole("button", { name: "Change" }));
    const xlm = await screen.findByRole("radio", { name: "XLM" }) as HTMLInputElement;
    await waitFor(() => expect(xlm.checked).toBe(true));
    expect(s.writes()).toEqual([]);
    await choose("USDC + XLM");
    await waitFor(() => expect(s.posts(`/v1/groups/${MADE}/holds`).map((c) => c.body)).toEqual([{ holds: "MIXED" }]));
  });

  it("shows its coins and that it is not set up beside the chat, reading no earlier vault", async () => {
    const s = server(over(members));
    await open(`#/g/${MADE}/chat`);
    const orb = await screen.findByRole("button", { name: /^Not set up yet\./ });
    expect([...orb.querySelectorAll(".orb-coins .coin")]).toHaveLength(1);
    expect(screen.queryByText("Not available")).toBeNull();
    expect(s.calls.filter((c) => c.path.endsWith(`/${MADE}/vault`))).toEqual([]);
  });

  it("opens its map into the orbit, with its coins and the way to the set-up", async () => {
    const s = server(over(members));
    await open(`#/g/${MADE}/map`);
    const orb = await screen.findByRole("button", { name: /^Not set up yet\. Back to chat/ });
    expect(orb.getAttribute("aria-expanded")).toBe("true");
    const orbit = within(screen.getByRole("region", { name: "Where the money is" }));
    expect(orbit.getByRole("button", { name: "XLM: 0. Show details" })).toBeTruthy();
    expect(orbit.queryByRole("button", { name: /USDC/ })).toBeNull();
    expect(orbit.getByRole("link", { name: "Set up the group" }).getAttribute("href")).toBe(`#/g/${MADE}/members`);
    expect(screen.queryByRole("radio")).toBeNull();
    expect(s.calls.filter((c) => c.path.endsWith(`/${MADE}/vault`))).toEqual([]);
  });

  it("opens its map for another member too, who is offered no set-up", async () => {
    server(over([{ userId: BO, displayName: "Bo", role: "CREATOR", smartAccount: null }, { userId: ME, displayName: "Ada", role: "MEMBER", smartAccount: null }]));
    await open(`#/g/${MADE}/map`);
    await screen.findByRole("button", { name: "XLM: 0. Show details" });
    expect(screen.queryByRole("link", { name: "Set up the group" })).toBeNull();
  });

  it("no longer calls invited somebody who has joined, though the list of invitations still does", async () => {
    const asked = { invitationId: id("9"), groupId: MADE, groupName: "Flat", person: bo, createdAt: "2026-12-25T10:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" };
    server({ ...over([...members, { userId: BO, displayName: "Bo", role: "MEMBER", smartAccount: null }]), "GET /v1/people": () => json({ ...empty, sentInvitations: [asked] }) });
    await open(`#/g/${MADE}/chat`);
    await screen.findByRole("button", { name: /^Not set up yet\./ });
    await waitFor(() => expect(document.querySelector(".room-side .facts-short")?.textContent).toBe("YouJoinedBoJoined"));
    expect(screen.getByRole("log").textContent).not.toContain("Waiting for them to accept");
  });

  it("offers another member no earlier vault, only that it is not set up", async () => {
    server(over([{ userId: BO, displayName: "Bo", role: "CREATOR", smartAccount: null }, { userId: ME, displayName: "Ada", role: "MEMBER", smartAccount: null }]));
    await open(`#/g/${MADE}/vault`);
    await screen.findByText((_, el) => el?.tagName === "P" && el.textContent === "Bo sets it up when everyone is in");
    expect(screen.getByRole("heading", { level: 2, name: "Not set up yet" })).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("button", { name: /Deposit|Create|Set up/ })).toBeNull();
  });
});
