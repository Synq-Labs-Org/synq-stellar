// @vitest-environment jsdom
/** LOCAL_UNIT. "Who can see this": what it says in each case and when a read fails, and that it disturbs nothing. */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { paymentAbout, WhoSees, type About } from "../src/views/who-sees/WhoSees.tsx";
import * as words from "../src/views/who-sees/words.ts";
import { GROUP, json, refusal } from "./helpers.ts";

const id = (n: number): string => `${n}0000000-0000-4000-8000-000000000000`;
const ME = id(1);
const member = (n: number, displayName: string) => ({ userId: id(n), displayName, role: n === 1 ? "CREATOR" : "MEMBER", smartAccount: null });
const group = { group: { id: GROUP, chainGroupId: "ab".repeat(32), name: "Lisbon trip fund", createdBy: ME, holds: null }, members: [member(1, "Ada"), member(2, "Ravi"), member(3, "Mei")] };
const ai = (over: object = {}, me: object = {}) => ({
  available: true, reason: null, sentence: null, me: { on: true, switch: "ON", ...me },
  group: { allowed: true, on: true, consented: true, consentedOlder: false, newLines: [], ...over },
  notice: { version: 3, lines: ["x"] }, ownNotice: { version: 2, lines: ["x"] },
});
const capabilities = (on: boolean) => ({ capabilities: on ? [{ capability: "assistant", status: "ENABLED" }] : [] });

type Answer = () => Response | Promise<Response>;
function server(over: Record<string, Answer> = {}): string[] {
  const calls: string[] = [];
  const table: Record<string, Answer> = {
    "/v1/capabilities": () => json(capabilities(true)),
    [`/v1/groups/${GROUP}`]: () => json(group),
    [`/v1/groups/${GROUP}/assistant`]: () => json(ai()),
    ...over,
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const path = url.split("?")[0]!;
    calls.push(`${init.method ?? "GET"} ${path}`);
    return (await table[path]?.()) ?? refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  return calls;
}
const lost: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
const never: Answer = () => new Promise<Response>(() => {});

const open = async (about: About) => {
  render(<WhoSees about={about} />);
  await userEvent.click(screen.getByRole("button", { name: "Who can see this" }));
  return within(screen.getByRole("dialog", { name: "Who can see this" }));
};
const line = (dialog: ReturnType<typeof within>, who: string | RegExp) => dialog.getByRole("heading", { name: who }).closest("li")!;
const aboutGroup: About = { kind: "group", groupId: GROUP, me: ME, unset: false };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the card", () => {
  it("reads nothing until it is opened, changes nothing, and gives the keyboard back", async () => {
    const calls = server();
    function Page() {
      const [amount, setAmount] = useState("");
      return <><input aria-label="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} /><WhoSees about={aboutGroup} /></>;
    }
    render(<Page />);
    await userEvent.type(screen.getByLabelText("Amount"), "25");
    expect(calls).toEqual([]);
    const button = screen.getByRole("button", { name: "Who can see this" });
    button.focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Close" })).toBe(document.activeElement);
    await screen.findByText("Ravi and Mei");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button).toBe(document.activeElement);
    expect((screen.getByLabelText("Amount") as HTMLInputElement).value).toBe("25");
    expect(calls.every((call) => call.startsWith("GET "))).toBe(true);
  });

  it("says in words what each mark shows", async () => {
    server();
    const dialog = await open(aboutGroup);
    await dialog.findByText("Ravi and Mei");
    expect(line(dialog, /^Anyone/).textContent).toContain("Sees it.");
    expect(line(dialog, /^Sync's AI/).textContent).toContain("Only when asked.");
  });

  it("shows … while reading, and no name it does not have", async () => {
    server({ "/v1/capabilities": never, [`/v1/groups/${GROUP}`]: never });
    const dialog = await open(aboutGroup);
    expect(line(dialog, /^Members/).textContent).toContain("…");
    expect(line(dialog, /^Sync's AI/).textContent).toContain("…");
  });

  it.each([["refused", (): Response => refusal("INTERNAL", 500)], ["lost", lost]] as const)("says Not known when the reads are %s, and still says who can read", async (_, answer) => {
    server({ "/v1/capabilities": answer as Answer, [`/v1/groups/${GROUP}`]: answer as Answer });
    const dialog = await open(aboutGroup);
    await dialog.findByText("The other members");
    await waitFor(() => expect(line(dialog, /^Sync's AI/).textContent).toContain("Not known if it is on."));
  });

  it.each([
    ["off on the server", { "/v1/capabilities": () => json(capabilities(false)) }, "Off on this server."],
    ["off in the group", { [`/v1/groups/${GROUP}/assistant`]: () => json(ai({ on: false })) }, "Off in this group."],
    ["not let into the group", { [`/v1/groups/${GROUP}/assistant`]: () => json(ai({ allowed: false })) }, "Off in this group."],
    ["without the reader's yes", { [`/v1/groups/${GROUP}/assistant`]: () => json(ai({ consented: false })) }, "Not yours: you haven't."],
    ["with the reader's own switch off", { [`/v1/groups/${GROUP}/assistant`]: () => json(ai({}, { on: false, switch: "OFF" })) }, "Not yours: you haven't."],
  ] as [string, Record<string, Answer>, string][])("says so when Sync's AI is %s", async (_, table, text) => {
    server(table);
    const dialog = await open(aboutGroup);
    await waitFor(() => expect(line(dialog, /^Sync's AI/).textContent).toContain(text));
  });

  it("speaks of nobody else in a group of one", async () => {
    server({ [`/v1/groups/${GROUP}`]: () => json({ ...group, members: [member(1, "Ada")] }) });
    expect(await (await open(aboutGroup)).findByText("Nobody else yet")).toBeTruthy();
  });

  it("tells a payment into your own account apart, and names a contact it has to read", async () => {
    const address = `C${"A".repeat(55)}`;
    server({ "/v1/me/balances": () => json({ networkId: "ab".repeat(32), account: { address, deployed: true, balances: null }, wallets: [] }) });
    const dialog = await open({ kind: "payment", to: { type: "ADDRESS" }, address, stage: "before", amount: "5 XLM", wallet: true });
    await waitFor(() => expect(dialog.getByText("Sending 5 XLM to your account")).toBeTruthy());
    expect(line(dialog, /^Anyone/).textContent).toContain("ties this wallet to your Sync address");
  });
});

const base = { amount: "25 USDC", wallet: false, ai: "on" as const, link: false };
const ravi = { type: "PERSON" as const, name: "Ravi" };
const anyone = (said: words.Said): string => said.lines.find((l) => l.face === "anyone")!.text;

describe("the words", () => {
  it("say nothing is on the ledger only before anything can be", () => {
    expect(anyone(words.payment({ ...base, to: ravi, stage: "before" }))).toContain("Nothing is on the ledger yet.");
    for (const stage of ["unsure", "paid", "ended"] as const) expect(anyone(words.payment({ ...base, to: ravi, stage }))).not.toContain("Nothing is on the ledger");
    expect(anyone(words.payment({ ...base, to: ravi, stage: "ended" }))).toContain("If an attempt reached the network");
  });

  it("do not call a plain address a contact, and say what an invoice link shows", () => {
    const plain = words.payment({ ...base, to: { type: "ADDRESS" }, stage: "before" });
    expect(plain.lines.map((l) => l.who)).toContain("That address");
    expect(words.payment({ ...base, to: { type: "BUSINESS", name: "Cafe" }, stage: "paid" }).foot).toContain("invoice link");
  });

  it("take the case from the payment itself", () => {
    const payment = {
      kind: "PAYMENT", asset: "USDC", amountAtoms: "250000000", source: { type: "ACCOUNT", address: "C1" },
      payee: { type: "PERSON", name: "Ravi", address: "C2", personId: id(2), groupId: null },
    } as unknown as Parameters<typeof paymentAbout>[0];
    expect(paymentAbout(payment, { stage: "before", invoice: false })).toMatchObject({ kind: "payment", to: ravi, amount: "25 USDC", wallet: false });
    expect(paymentAbout(payment, { stage: "paid", invoice: true })).toMatchObject({ to: { type: "BUSINESS", name: "Ravi" } });
    expect(paymentAbout({ ...payment, kind: "GROUP_DEPOSIT", payee: { ...payment.payee, type: "GROUP", groupId: GROUP } }, { stage: "before", invoice: false }))
      .toMatchObject({ kind: "deposit", groupId: GROUP });
  });

  it("never claim what Sync does not do, and never name a company", () => {
    const stages = ["before", "unsure", "paid", "ended"] as const;
    const ais = ["reading", "unread", "off", "group-off", "on", "no-yes"] as const;
    const others = [null, "unread", [], ["Ravi", "Mei", "Noor", "Lee"]] as const;
    const all: words.Said[] = ais.flatMap((value) => [
      ...stages.flatMap((stage) => [
        ...([ravi, { type: "ADDRESS" }, { type: "SELF" }, { type: "BUSINESS", name: "Cafe" }] as const).map((to) => words.payment({ ...base, to, stage, ai: value, wallet: true, link: true })),
        words.deposit({ name: "Trip", amount: "5 USDC", stage, wallet: true, others: ["Ravi"], ai: value, link: true }),
      ]),
      ...others.flatMap((list) => [words.group({ name: "Trip", others: list, ai: value, unset: true }), ...[true, false].map((only) => words.ask({ name: "Trip", others: list, ai: value, only }))]),
      words.join({ name: "Trip", ai: value }), words.cross({ into: "group", ai: value }),
      ...[true, false].map((isOpen) => words.contact({ name: "Ravi", open: isOpen, ai: value })),
    ]);
    const text = JSON.stringify(all);
    expect(text).not.toMatch(/anonymous|untraceable|private|hidden|encrypt|\bsafe|secure|anthropic|claude|undefined|\[object/i);
    for (const said of all) expect(new Set(said.lines.map((l) => l.face)).size).toBe(said.lines.length);
  });
});
