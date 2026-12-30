// @vitest-environment jsdom
/** LOCAL_UNIT. Activity and Members of a group: what is shown when it cannot be read, and changing who the rules list. */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@sync-stellar/schemas";
import { Activity } from "../src/views/Activity.tsx";
import { CoinMembers, type CoinMembersProps } from "../src/views/members-tab/CoinMembers.tsx";
import { Faces } from "../src/views/members-tab/Faces.tsx";
import { headline, type Entry } from "../src/views/members-tab/model.ts";
import { GroupReadsProvider } from "../src/views/group/reads.tsx";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { HOLDER, MEMBER, treeOf } from "./asset-groups-fixtures.ts";
import { firstParams } from "./asset-groups-terms-fixtures.ts";
import { chatEventFor } from "./app-fixtures.ts";
import { GROUP, json, refusal, TX } from "./helpers.ts";
import {
  active, asked, at, balances, BO, click, enabled, group, ME, names, on, passkey, posted, operation, proposalOperation, RULES, SOURCES, useScreens, version,
} from "./asset-groups-screens-kit.tsx";

// The server's digest, which the fixtures use, opens the database migrations on import: a browser-like run cannot.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();

const ada = { userId: ME, displayName: "Ada", role: "CREATOR" as const, smartAccount: MEMBER };
const bo = { userId: BO, displayName: "Bo", role: "MEMBER" as const, smartAccount: HOLDER };
const show = (over: Partial<CoinMembersProps> = {}) => render(
  <GroupReadsProvider groupId={GROUP}>
    <CoinMembers groupId={GROUP} group={group()} me={ME} members={[ada, bo]} names={names} events={[]} isCreator={false} {...over} />
  </GroupReadsProvider>,
);
const terms = (activeOver: Record<string, unknown> | null = {}, proposal: unknown = null) =>
  on("GET", /\/terms$/, () => json({ vault: SOURCES, active: activeOver && { ...active, hash: RULES, ...activeOver }, proposal }));
const holding = (rows: readonly (readonly [string, string, string])[], over: Record<string, unknown> = {}) =>
  on("GET", /\/holders$/, () => json({ holders: rows.map(([userId, address, sharesAtoms]) => ({ userId, address, sharesAtoms, member: true, approved: true, payableAt: null, ...over })) }));
const face = (name: RegExp) => screen.findByRole("button", { name });
const open = async (name: RegExp) => { fireEvent.click(await face(name)); return within(screen.getByRole("dialog", { name: "Member" })); };
const text = (): string => document.body.textContent!;
const remove = async () => {
  const sheet = await open(/Bo/);
  fireEvent.click(await sheet.findByRole("button", { name: "Remove from the rules" }));
  return sheet;
};
/** The server prepares the proposal that leaves Bo out. */
const prepares = () => on("POST", /\/terms$/, () => json(proposalOperation(firstParams({ members: [MEMBER], version: 2n }))));

/** A whole paragraph, word for word, though the name in it stands in its own box. */
const paragraph = (words: string) => (_: string, e: Element | null): boolean => e?.tagName === "P" && e.textContent === words;

describe("what each holds", () => {
  it("is a part of everything, from the shares read", async () => {
    show();
    expect((await face(/You/)).textContent).toContain("10%");
    expect((await face(/Bo/)).textContent).toContain("0%");
  });

  it.each([["balances", /\/balances$/], ["holders", /\/holders$/]])("is Not known, never 0, when the %s cannot be read", async (_name, path) => {
    on("GET", path, () => refusal("READ_UNAVAILABLE", 503));
    show();
    await waitFor(async () => expect((await face(/Bo/)).textContent).toContain("Not known"));
    expect(text()).not.toContain("%");
    expect(screen.getByRole("heading").textContent).toContain("Two in the group");
  });

  it("says it is reading until both have answered", async () => {
    on("GET", /\/holders$/, () => new Promise<Response>(() => {}));
    show();
    expect((await face(/Bo/)).textContent).toContain("Reading…");
  });

  it("is 0% with nothing there", async () => {
    on("GET", /\/balances$/, () => json({ ...balances(), totalShares: "0" }));
    holding([]);
    show();
    await waitFor(async () => expect((await face(/Bo/)).textContent).toContain("0%"));
    expect(screen.getByRole("heading").textContent).toContain("Nobody owns a share yet");
  });

  it("is Not known when the shares do not add up", async () => {
    holding([[ME, MEMBER, "900000000"], [BO, HOLDER, "900000000"]]);
    show();
    await waitFor(async () => expect((await face(/Bo/)).textContent).toContain("Not known"));
  });
});

describe("leaving somebody out of the rules", () => {
  it("asks everyone to sign new rules without exactly that person, and signs nothing before it is asked", async () => {
    prepares();
    show();
    const sheet = await remove();
    expect(sheet.getByText(paragraph("Everyone else signs. Bo holds no share, so they do not have to."))).toBeTruthy();
    expect(sheet.getByText("This changes the rules only. It does not remove them from the chat.")).toBeTruthy();
    expect(sheet.getByText("Somebody with no share does not sign, and only those who stay can add them back.")).toBeTruthy();
    expect(posted(/terms$/)).toHaveLength(0);
    fireEvent.click(sheet.getByRole("button", { name: "Ask everyone to sign" }));
    await enabled();
    expect((posted(/terms$/)[0]!.body as { memberIds: string[] }).memberIds).toEqual([ME]);
    expect(screen.queryByRole("dialog", { name: "Member" })).toBeNull();
    expect(passkey).not.toHaveBeenCalled();
  });

  it("says the person signs too while they hold a share", async () => {
    holding([[ME, MEMBER, "100000000"], [BO, HOLDER, "100000000"]]);
    show();
    expect((await remove()).getByText(paragraph("Everyone signs, Bo too. Their money stays theirs."))).toBeTruthy();
  });

  it("can be kept after all", async () => {
    show();
    const sheet = await remove();
    fireEvent.click(sheet.getByRole("button", { name: "Keep" }));
    expect(sheet.getByRole("button", { name: "Remove from the rules" })).toBeTruthy();
    expect(posted(/terms$/)).toHaveLength(0);
  });

  it("sends nothing when the passkey is cancelled, and can be asked again", async () => {
    prepares();
    passkey.mockRejectedValueOnce(new DOMException("cancelled", "NotAllowedError"));
    show();
    fireEvent.click((await remove()).getByRole("button", { name: "Ask everyone to sign" }));
    await enabled();
    await click("Approve with passkey");
    await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1));
    await enabled();
    expect(posted(/signature$/)).toHaveLength(0);
    await click("Approve with passkey");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(1));
  });

  it("says it does not know after a lost answer, and asks again only about the same request with the same key", async () => {
    prepares();
    on("POST", /\/signature$/, () => Promise.reject(new TypeError("Failed to fetch")));
    show();
    fireEvent.click((await remove()).getByRole("button", { name: "Ask everyone to sign" }));
    await enabled();
    await click("Approve with passkey");
    await screen.findByRole("heading", { name: "We don't know yet" });
    await click("Ask for the result of this same request");
    await waitFor(() => expect(posted(/signature$/)).toHaveLength(2));
    const [first, second] = posted(/signature$/);
    expect(second!.body).toEqual(first!.body);
    expect(passkey).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain("Failed");
  });

  it("says why when the server refuses to prepare it", async () => {
    on("POST", /\/terms$/, () => refusal("PROPOSAL_PENDING", 409));
    show();
    fireEvent.click((await remove()).getByRole("button", { name: "Ask everyone to sign" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(passkey).not.toHaveBeenCalled();
  });

  it("is not offered while other new rules wait, and says so", async () => {
    terms({}, version(2, { members: [{ address: MEMBER, userId: ME, approved: false }] }));
    show();
    const sheet = await open(/Bo/);
    expect(await sheet.findByText("New rules without them wait for signatures.")).toBeTruthy();
    expect(sheet.getByRole("link", { name: "See the new rules" }).getAttribute("href")).toBe(`#/g/${GROUP}/mandate`);
    expect(sheet.queryByRole("button", { name: "Remove from the rules" })).toBeNull();
  });

  it.each([["paused", { paused: true }], ["with the agent stopped", { agentRevoked: true }], ["once the rules have ended", { expiresAt: at(-10) }]])("is still offered %s", async (_name, over) => {
    terms(over);
    show();
    expect((await open(/Bo/)).getByRole("button", { name: "Remove from the rules" })).toBeTruthy();
  });

  it("is not offered to somebody the rules leave out", async () => {
    terms({ members: [{ address: HOLDER, userId: BO, approved: true }] });
    show();
    const sheet = await open(/Bo/);
    expect(sheet.queryByRole("button", { name: "Remove from the rules" })).toBeNull();
    expect((await face(/You/)).textContent).toContain("Left out of the rules");
  });

  it("is not offered when the rules cannot be read, and says so", async () => {
    on("GET", /\/terms$/, () => refusal("READ_UNAVAILABLE", 503));
    show();
    const sheet = await open(/Bo/);
    expect(await sheet.findByText(/The rules cannot be read just now/)).toBeTruthy();
    expect(sheet.queryByRole("button", { name: "Remove from the rules" })).toBeNull();
  });

  it("offers nothing to change before the first rules", async () => {
    terms(null);
    show();
    const sheet = await open(/Bo/);
    expect(sheet.queryByRole("button", { name: /rules/ })).toBeNull();
  });
});

describe("others in the group", () => {
  it("offers to add to the rules somebody who is not in them", async () => {
    terms({ members: [{ address: MEMBER, userId: ME, approved: true }] });
    prepares();
    show();
    const sheet = await open(/Bo/);
    expect((await face(/Bo/)).textContent).toContain("Not in the rules yet");
    fireEvent.click(await sheet.findByRole("button", { name: "Add to the rules" }));
    await waitFor(() => expect((posted(/terms$/)[0]!.body as { memberIds: string[] }).memberIds).toEqual([ME, BO]));
  });

  it("keeps somebody who left the group and still holds a share, and pays them out only when it is due", async () => {
    holding([[ME, MEMBER, "100000000"], [BO, HOLDER, "100000000"]], { member: false, approved: false, payableAt: at(-1) });
    terms({ members: [{ address: MEMBER, userId: ME, approved: true }] });
    on("POST", /\/payout$/, () => refusal("READ_UNAVAILABLE", 503));
    show({ members: [ada] });
    expect((await face(/Bo/)).textContent).toContain("Left the group");
    fireEvent.click((await open(/Bo/)).getByRole("button", { name: "Pay out to their own address" }));
    await waitFor(() => expect(posted(/payout$/)[0]!.body).toEqual({ holder: HOLDER }));
  });

  it("shows invitations that are still open, and no others", async () => {
    const person = (userId: string, displayName: string) => ({ userId, displayName, username: null, photo: null, relation: "CONTACT", requestId: null, chatId: null });
    const invitation = (userId: string, name: string, expiresAt: string) => ({ invitationId: userId, groupId: GROUP, groupName: "Trip", person: person(userId, name), createdAt: at(-100), expiresAt });
    const people = { data: { contacts: [], sentInvitations: [invitation("c", "Cy", at(1000)), invitation("d", "Dee", at(-1))] }, loading: false, error: null };
    show({ people: people as never });
    expect((await face(/Cy/)).textContent).toContain("Invited");
    expect(screen.queryByRole("button", { name: /Dee/ })).toBeNull();
    const sheet = await open(/Cy/);
    expect(sheet.getByText("Invited. Not joined yet.")).toBeTruthy();
    expect(sheet.queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(asked.filter((a) => a.method === "POST")).toHaveLength(0);
  });

  it("draws sixteen people with long names, each one a button", () => {
    const long = "Maximiliana Theodora Vanderbilt-Konstantinopolous of the Upper Valley";
    const entries: Entry[] = Array.from({ length: 16 }, (_, i) => ({ key: String(i), userId: null, name: `${long} ${i}`, you: false, standing: "member", address: null, part: { kind: "unknown" } }));
    render(<Faces entries={entries} onOpen={() => {}} />);
    expect(screen.getAllByRole("button")).toHaveLength(16);
    expect(headline(entries).title).toBe("16 in the group");
    cleanup();
  });
});

describe("paying a former member out", () => {
  const formerly = (payableAt: string | null) => {
    holding([[ME, MEMBER, "100000000"], [BO, HOLDER, "5000000"]], { member: false, approved: false, payableAt });
    terms({ members: [{ address: MEMBER, userId: ME, approved: true }] });
  };
  const sheetOfBo = async () => { show({ members: [ada] }); return open(/Bo/); };

  it("is not offered before their seven days have passed, and says from when", async () => {
    formerly(at(3600));
    const sheet = await sheetOfBo();
    expect(await sheet.findByText(/can be paid out to their own address from/)).toBeTruthy();
    expect(sheet.queryByRole("button", { name: /Pay out/ })).toBeNull();
    expect(posted(/payout$/)).toHaveLength(0);
  });

  it("is not offered when it cannot be done at all", async () => {
    formerly(null);
    const sheet = await sheetOfBo();
    expect(await sheet.findByText("They cannot be paid out now.")).toBeTruthy();
    expect(sheet.queryByRole("button", { name: /Pay out/ })).toBeNull();
  });

  it("pays only their own address, shown whole before the passkey", async () => {
    formerly(at(-1));
    on("POST", /\/payout$/, () => json(operation("ASSET_PAY_OUT", treeOf("pay_out_former"))));
    fireEvent.click((await sheetOfBo()).getByRole("button", { name: "Pay out to their own address" }));
    await enabled();
    expect(posted(/payout$/)[0]!.body).toEqual({ holder: HOLDER });
    expect(text()).toContain(HOLDER);
  });

  it("is offered when the rules cannot be read", async () => {
    holding([[ME, MEMBER, "100000000"], [BO, HOLDER, "5000000"]], { member: false, approved: false, payableAt: at(-1) });
    on("GET", /\/terms$/, () => refusal("READ_UNAVAILABLE", 503));
    const sheet = await sheetOfBo();
    expect(await sheet.findByText(/The rules cannot be read just now/)).toBeTruthy();
    expect(sheet.getByRole("button", { name: "Pay out to their own address" })).toBeTruthy();
  });
});

describe("new rules that can no longer be signed", () => {
  const late = () => version(2, { approvalDeadline: at(-60), members: [{ address: MEMBER, userId: ME, approved: false }] });

  it("do not keep anybody from being left out", async () => {
    terms({}, late());
    show();
    expect((await open(/Bo/)).getByRole("button", { name: "Remove from the rules" })).toBeTruthy();
  });

  it("do not keep anybody from being added", async () => {
    terms({ members: [{ address: MEMBER, userId: ME, approved: true }] }, late());
    show();
    expect((await open(/Bo/)).getByRole("button", { name: "Add to the rules" })).toBeTruthy();
  });
});

describe("the group's story", () => {
  const events: ChatEvent[] = [
    chatEventFor("1", { role: "MEMBER" }, "MEMBER_JOINED"),
    chatEventFor("2", { executionId: "55555555-5555-4555-8555-555555555555", transaction: TX, txHash: TX, state: "UNKNOWN", finality: "UNKNOWN", action: "DEPOSIT", ledger: null }, "TX_STATE"),
    chatEventFor("3", { text: "loose words from somewhere" }, "RISK_ALERT"),
    chatEventFor("4", { expected: "at least 10 USDC", seen: "9 USDC" }, "RISK_ALERT"),
  ];

  it("says an alert only from its checked fields, and never calls an unknown result done or failed", () => {
    render(<Activity groupId={GROUP} names={() => "Ada"} events={events} />);
    expect(text()).not.toContain("loose words");
    expect(text()).toContain("The agent will lend nothing more for this group.");
    const row = screen.getByRole("button", { name: /Adding money/ });
    expect(within(row).getByText("Unknown")).toBeTruthy();
    expect(text()).not.toContain("Money was added");
  });

  const moved = (seq: string, finality: "PENDING" | "CONFIRMED" | "FAILED" | "UNKNOWN", memberId?: string, action = "DEPOSIT"): ChatEvent => chatEventFor(seq, {
    executionId: `${seq.repeat(8)}-5555-4555-8555-555555555555`, transaction: TX, txHash: TX, action, ledger: null, finality,
    state: { PENDING: "SUBMITTED", CONFIRMED: "CONFIRMED", FAILED: "FAILED", UNKNOWN: "UNKNOWN" }[finality], ...(memberId ? { memberId } : {}),
  }, "TX_STATE");
  const draw = (list: ChatEvent[]) => render(<Activity groupId={GROUP} names={(id) => (id === BO ? "Bo" : "Ada")} events={list} />);
  const lines = (): string[] => [...document.querySelectorAll(".group-activity .line-words > span")].map((e) => e.textContent!.replaceAll("\u00a0", " "));

  it("names who did it, only of what happened or is under way", () => {
    draw([moved("1", "CONFIRMED", BO), moved("2", "PENDING", BO), moved("3", "FAILED", BO), moved("4", "UNKNOWN", BO), moved("6", "CONFIRMED")]);
    expect(lines().sort()).toEqual(["Adding money", "Adding money failed", "Bo added money", "Bo is adding money", "Money was added"]);
    expect(text()).not.toMatch(/USDC|XLM/);
  });

  it("says in a word every state that is not confirmed, and keeps a confirmed line quiet", () => {
    draw([moved("1", "CONFIRMED"), moved("2", "PENDING"), moved("3", "FAILED"), moved("4", "UNKNOWN")]);
    const shown = [...document.querySelectorAll(".act-state")].map((e) => e.textContent);
    expect(shown.sort()).toEqual(["Failed", "Submitted", "Unknown"]);
    expect(document.querySelector(".act-state .sr-only")).toBeNull();
    expect(document.querySelector("[data-status=confirmed]")!.className).toBe("sr-only");
  });

  it("marks an alert and a refused plan with a warning, and nothing else", () => {
    draw([chatEventFor("1", { role: "MEMBER" }, "MEMBER_JOINED"), chatEventFor("2", { verdict: "DENIED", reasons: [] }, "PLAN_DENIED"),
      chatEventFor("3", {}, "RISK_ALERT"), moved("4", "CONFIRMED")]);
    expect(document.querySelectorAll(".act-warning")).toHaveLength(2);
  });

  it("shows the server's own lines under People, and never a message or an erased one", () => {
    const said = (seq: string, actor: string, payload: object): ChatEvent => ({ ...chatEventFor(seq, payload), actor });
    draw([moved("1", "CONFIRMED"), said("2", "system", { text: "Bo left the group", notice: "LEFT", userId: BO }),
      said("3", BO, { text: "see you all" }), said("4", BO, { text: "Message removed", erased: true }), said("6", "system", { text: "Message removed", erased: true })]);
    press("People");
    expect(lines()).toEqual(["Bo left the group"]);
    press("All");
    expect(lines().sort()).toEqual(["Bo left the group", "Money was added"]);
    expect(text()).not.toContain("Message removed");
    expect(text()).not.toContain("see you all");
  });

  const usdc = (atoms: string) => ({ assetId: ASSET_IDS.USDC, atoms });
  const figured = (seq: string, more: object, action = "DEPOSIT", finality: "CONFIRMED" | "PENDING" = "CONFIRMED"): ChatEvent => {
    const event = moved(seq, finality, BO, action);
    return { ...event, payload: { ...(event.payload as object), ...more } };
  };

  it("says how much was added or taken out, naming the signer only where it was their own money", () => {
    draw([
      figured("1", { amounts: [usdc("500000000")], moved: "deposit", ownMoney: true }),
      figured("2", { amounts: [usdc("1"), { assetId: ASSET_IDS.XLM, atoms: "170141183460469231731687303715884105727" }], moved: "take", ownMoney: true }, "REDEEM_IN_KIND"),
      figured("3", { amounts: [usdc("50000000")], moved: "pay_former" }, "ASSET_PAY_OUT"),
      figured("4", { amounts: [usdc("30000000")], moved: "free", ownMoney: true }, "ASSET_UNWIND"),
      figured("6", { amounts: [usdc("70000000")], moved: "deposit" }),
    ]);
    expect(lines().sort()).toEqual([
      "5 USDC was paid out to a former member",
      "7 USDC was added",
      "Bo added 50 USDC",
      "Bo freed 3 USDC for a withdrawal",
      "Bo took out 0.0000001 USDC and 17,014,118,346,046,923,173,168,730,371,588.4105727 XLM",
    ]);
    // Where the money was not the signer's, their face is not beside it either.
    expect(document.querySelectorAll(".act-face > .avatar")).toHaveLength(3);
  });

  it("says what the agent lent, took back and paid", () => {
    draw([figured("1", { amounts: [usdc("10000000")], moved: "lend" }, "ASSET_AGENT"), figured("2", { amounts: [usdc("20000000")], moved: "unlend" }, "ASSET_AGENT"),
      figured("3", { amounts: [usdc("30000000")], moved: "expense" }, "ASSET_AGENT")]);
    expect(lines().sort()).toEqual(["The agent lent 1 USDC", "The agent paid an expense of 3 USDC", "The agent took 2 USDC back from lending"]);
  });

  it("shows no figure on an unsettled line, for an unknown coin or from a shape it does not know", () => {
    draw([
      figured("1", { amounts: [usdc("500000000")], moved: "deposit", ownMoney: true }, "DEPOSIT", "PENDING"),
      figured("2", { amounts: [{ assetId: ASSET_IDS.USDC.replace("CBIELT", "CAAAAA"), atoms: "5" }], moved: "deposit", ownMoney: true }),
      figured("3", { amounts: [{ assetId: ASSET_IDS.USDC, atoms: 5 }], moved: "deposit", ownMoney: true }),
      figured("4", { amounts: [usdc("5")], moved: "gifted" }),
    ]);
    expect(lines().sort()).toEqual(["Bo added money", "Bo added money", "Bo added money", "Bo is adding money"]);
  });

  it("shows one kind of thing at a time", () => {
    render(<Activity groupId={GROUP} names={() => "Ada"} events={events} />);
    press("People");
    expect(text()).toContain("Ada joined the group");
    expect(text()).not.toContain("Adding money");
    press("Money");
    expect(text()).toContain("Adding money");
    expect(text()).not.toContain("joined the group");
    press("All");
    expect(text()).toContain("joined the group");
  });

  it("says there is nothing yet only once the stream is live", () => {
    render(<Activity groupId={GROUP} names={() => "Ada"} events={[]} />);
    expect(screen.getByRole("heading", { name: "Nothing yet" })).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

const press = (name: string): void => { fireEvent.click(screen.getByRole("button", { name })); };
