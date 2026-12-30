// @vitest-environment jsdom
/** LOCAL_UNIT. Plain words about rules may be shorter than the signed rules, never milder. */
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssetBalances } from "@sync-stellar/schemas";
import { NO_TERMS_TEXT } from "../src/lib/asset-groups-terms.ts";
import { agreedRows, changes, NO_TERMS_HASH } from "../src/views/group/decisions-tab/plain.ts";
import { decodeParams, type AssetParams } from "../src/lib/asset-groups-params.ts";
import { RulesWords } from "../src/views/asset-groups/RulesWords.tsx";
import { ProposalCard, type ProposalCardProps } from "../src/views/group/decisions-tab/ProposalCard.tsx";
import { apartFromReader } from "../src/lib/names.ts";
import { Activity } from "../src/views/Activity.tsx";
import { GroupView } from "../src/views/Group.tsx";
import { baseEntries } from "../src/views/Members.tsx";
import { AgentCard } from "../src/views/group/strategies-tab/AgentCard.tsx";
import { xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { GROUP } from "./helpers.ts";
import { address, bytes, HOLDER, i128, MEMBER, NOW, POOL, SECONDS, u32, u64 } from "./asset-groups-fixtures.ts";
import { firstParams, limit, map, price, vec, writtenHash, type ParamsOver } from "./asset-groups-terms-fixtures.ts";

// In a browser-like run bytes come from two realms, and the Stellar SDK accepts only one: use Node's for both.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});
// The server's digest, which the fixtures use, opens the database migrations on import: a browser-like run cannot.
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
afterEach(cleanup);

const ME = "11111111-1111-4111-8111-111111111111", BO = "22222222-2222-4222-8222-222222222222";
const dec = (over: ParamsOver = {}): AssetParams => decodeParams(new Uint8Array(Buffer.from(firstParams(over).toXdr())));
const USDC = 10_000_000n;
/** One coin's limits, in whole coins. */
const lim = (v: { at?: bigint; period?: bigint; total?: bigint; keep?: number; expense?: bigint; expensePeriod?: bigint } = {}) => map({
  max_action: i128((v.at ?? 0n) * USDC), max_period_spend: i128((v.period ?? 0n) * USDC), agent_budget: i128((v.total ?? 0n) * USDC),
  min_liquid_bps: u32(v.keep ?? 0), expense_max_op: i128((v.expense ?? 0n) * USDC), expense_max_period: i128((v.expensePeriod ?? 0n) * USDC),
});

describe("what the agent may do, on Strategies", () => {
  const balances = (lent: bigint): AssetBalances => ({ assets: [{ asset: "USDC", inPoolsAtoms: String(lent * USDC) }, { asset: "XLM", inPoolsAtoms: "0" }] } as unknown as AssetBalances);
  const pays = dec({ fields: { assets: vec([lim({ at: 500n, period: 500n, total: 5000n, expense: 500n, expensePeriod: 500n }), limit()]), expense_payee: vec([address(HOLDER)]) } });
  const card = (params: AssetParams, held: AssetBalances | null) => {
    cleanup();
    render(<AgentCard state="On" params={params} balances={held} paused={false} stopped={false} onStop={() => {}} changeHref="#/x" />);
    return document.body.textContent!;
  };

  it("says it may pay expenses, to whom and how much, though it may lend nothing", () => {
    const text = card(pays, balances(400n));
    expect(text).toContain("May pay expenses to ");
    expect(text).toContain("up to 500 USDC at once, 500 USDC a day");
    expect(text).not.toContain("All of it is cash");
    expect(text).not.toContain("Change what it may do");
  });

  it("says all of it is cash only from balances that were read", () => {
    const nothing = dec();
    expect(card(nothing, balances(0n))).toContain("All of it is cash.");
    expect(card(nothing, balances(400n))).toContain("Some of it is lent.");
    expect(card(nothing, null)).not.toContain("All of it is cash");
    expect(card(nothing, null)).toContain("What is lent is not known.");
    expect(card(nothing, balances(0n))).toContain("May not lend or pay expenses.");
  });

  it("says the expenses beside the lending", () => {
    const both = dec({ fields: { assets: vec([lim({ at: 50n, period: 100n, total: 1000n, expense: 20n, expensePeriod: 40n }), limit()]), expense_payee: vec([address(HOLDER)]), pools: vec([map({ pool: address(POOL), wasm_hash: bytes("cc".repeat(32)), asset: u32(0), max_exposure_bps: u32(5000) })]) } });
    const text = card(both, balances(0n));
    expect(text).toContain("May lend up to 50% of USDC and pay expenses");
    expect(text).toContain("up to 20 USDC at once, 40 USDC a day");
  });
});

describe("what a proposal changes, where two rules only mean something together", () => {
  const DAY = 86_400;
  const rules = (days: number, v: Parameters<typeof lim>[0], over: Record<string, ReturnType<typeof u32>> = {}, version = 1n) =>
    dec({ version, fields: { assets: vec([lim(v), limit()]), period_secs: u64(days * DAY), ...over } });
  const said = (a: AssetParams, b: AssetParams) => changes(a, b, (who) => who);
  const move = (period: bigint) => ({ at: 10n, period, total: 10_000n });

  it("says a limit and its period as one, and as risky when more can move in some stretch of time", () => {
    const found = said(rules(30, move(100n)), rules(1, move(50n), {}, 2n));
    expect(found).toEqual([{ title: "Move more over time", label: "Over time, USDC", from: "100 USDC in 30 days", to: "50 USDC a day", risk: true, looser: true }]);
  });

  it.each<[string, number, bigint, number, bigint, boolean]>([
    ["the same amount over longer", 1, 100n, 30, 100n, false],
    ["less over longer", 1, 100n, 30, 90n, false],
    ["under half the amount at a lower rate", 30, 100n, 15, 50n, false],
    ["the same rate with most of the amount, which can add up to more", 30, 100n, 27, 90n, true],
    ["the same amount sooner", 30, 100n, 29, 100n, true],
    ["more at once over much longer", 1, 100n, 30, 101n, true],
  ])("%s", (_name, days, amount, nextDays, next, risk) => {
    const found = said(rules(days, move(amount)), rules(nextDays, move(next), {}, 2n));
    expect(found.map((c) => [c.label, !!c.risk])).toEqual([["Over time, USDC", risk]]);
  });

  it("names the period it has, never each day for another one", () => {
    const [more] = said(rules(30, move(100n)), rules(30, move(200n), {}, 2n));
    expect(more).toMatchObject({ title: "Move more in 30 days", label: "In 30 days, USDC" });
    expect(said(rules(1, move(100n)), rules(1, move(50n), {}, 2n))[0]!.title).toBe("Move less each day");
  });

  it("says expenses with their period too", () => {
    const paid = (days: number, amount: bigint, version = 1n) => dec({ version, fields: { assets: vec([lim({ expense: 10n, expensePeriod: amount }), limit()]), period_secs: u64(days * DAY) } });
    expect(said(paid(30, 100n), paid(1, 50n, 2n))).toEqual([{ title: "Change expense limits", label: "Expenses over time, USDC", from: "100 USDC in 30 days", to: "50 USDC a day", risk: true, looser: true }]);
  });

  it("says the price limits with their period", () => {
    const priced = (days: number, version = 1n) => dec({ version, fields: { period_secs: u64(days * DAY), price: vec([price({ priced_deposit: xdr.ScVal.scvBool(true) })]) } });
    const found = said(priced(30), priced(1, 2n));
    expect(found.map((c) => c.label)).toEqual(["Most by one member in 24 hours", "Most by everyone in 24 hours"]);
    expect(found[0]!.from).toMatch(/in 30 days$/);
    expect(found[0]!.to).toMatch(/in 24 hours$/);
  });

  it("says a later end as risky where the rules let anything happen until then", () => {
    const later = { expires_at: u64(SECONDS + 700 * DAY), agent_expires_at: u64(SECONDS + 700 * DAY) };
    const found = said(rules(1, move(100n)), rules(1, move(100n), later, 2n));
    expect(found).toEqual([{ title: "Renew the rules", label: "Rules end", from: expect.any(String), to: expect.any(String), risk: true, renewal: true }]);
    expect(said(rules(1, {}), rules(1, {}, later, 2n))).toEqual([]);
  });
});

const card = (over: Partial<ProposalCardProps>) => {
  cleanup();
  const signed = [{ address: MEMBER, userId: "u-ada", approved: true }];
  render(<ProposalCard proposal={{ members: signed, approvalDeadline: "2027-01-07T00:00:00.000Z", hash: "ab".repeat(32), termsText: null } as never}
    before={null} first={false} params={dec({ members: [MEMBER] })} unreadable={false} me={HOLDER} holders={{ holders: [] }} nameOf={() => "Ada"} named={(a) => a}
    now={NOW} canSign={false} onSign={() => {}} onStart={() => {}} starting={false} block={null} startError={null} {...over} />);
  return document.body.textContent!;
};
const holding = (address: string, userId: string, member: boolean) => ({ address, userId, sharesAtoms: "5", member, approved: true, payableAt: null });

describe("who must still sign", () => {
  it("names a holder left out who has not signed, and says so when they have", () => {
    const proposal = (approved: boolean) => ({
      members: [{ address: MEMBER, userId: "u-ada", approved: true }], approvalDeadline: "2027-01-07T00:00:00.000Z", hash: "ab".repeat(32), termsText: null,
      outsideHolders: [{ address: HOLDER, approved }],
    }) as never;
    const holders = { holders: [holding(HOLDER, "u-bo", true)] };
    const missing = card({ me: MEMBER, proposal: proposal(false), holders });
    expect(missing).toContain("so must sign too");
    expect(missing).not.toContain("whether they signed");
    expect(missing).not.toContain("Everyone signed");
    const done = card({ me: MEMBER, proposal: proposal(true), holders });
    expect(done).toContain("Everyone signed");
    expect(done).toContain("holding shares, signed too");
    expect(done).not.toContain("must sign too");
    expect(card({ me: HOLDER, proposal: proposal(true), holders })).not.toContain("Waiting for you");
  });

  it("does not say everyone signed while a holder left out of the new rules has to", () => {
    const text = card({ canSign: true, holders: { holders: [holding(HOLDER, "u-bo", false)] } });
    expect(text).not.toContain("Everyone signed");
    expect(text).toContain("Waiting for you");
    expect(text).toContain("1 of 1 listed signed");
    expect(card({ me: MEMBER, holders: { holders: [holding(HOLDER, "u-bo", false)] } })).toContain("Everyone listed signed");
  });

  it("does not say it while the holders cannot be read", () => {
    const text = card({ holders: null });
    expect(text).not.toContain("Everyone signed");
    expect(text).toContain("Whether anyone else holds shares is not known.");
  });

  it("still says it when nobody else holds shares, and of first rules", () => {
    const readNone = { members: [{ address: MEMBER, userId: "u-ada", approved: true }], approvalDeadline: "2027-01-07T00:00:00.000Z", hash: "ab".repeat(32), termsText: null, outsideHolders: [] } as never;
    expect(card({ proposal: readNone })).toContain("Everyone signed");
    expect(card({ first: true, holders: null })).toContain("Everyone signed");
  });

  it("gives seven days only to a holder the rules in force do not list", () => {
    expect(card({ holders: { holders: [holding(HOLDER, "u-bo", false)] } })).toContain("not longer");
    const removed = card({ holders: { holders: [holding(HOLDER, "u-bo", true)] } });
    expect(removed).toContain("so must sign too.");
    expect(document.querySelector(".decide-warn")!.textContent).not.toContain("7 days");
    expect(removed).toContain("cannot take effect without their signature");
  });
});

describe("what was agreed, and what the first rules say", () => {
  const row = (p: AssetParams, key: string) => agreedRows(p).find((r) => r.key === key);
  const words = (p: AssetParams, key: string) => [row(p, key)?.label, row(p, key)?.figures.map((f) => f.text), row(p, key)?.note];
  const on = { price: vec([price({ priced_deposit: xdr.ScVal.scvBool(true) })]) };

  it("says whether one coin may be added at a price, and what a wrong price could cost", () => {
    expect(words(dec({ fields: on }), "price")).toEqual(["Adding one coin at a price", ["On"], "a wrong price can cost the others up to 5% of their part a day, 15% in all"]);
    expect(words(dec(), "price")).toEqual(["Adding one coin at a price", ["Off"], undefined]);
  });

  it("says whether there are written terms", async () => {
    expect(words(dec(), "words")).toEqual(["Written terms", ["None"], undefined]);
    expect(words(dec({ fields: { terms_hash: bytes(writtenHash("Ask before September.")) } }), "words"))
      .toEqual(["Written terms", ["Yes"], "your own words, not checked by the contract"]);
    expect(NO_TERMS_HASH).toBe(writtenHash(NO_TERMS_TEXT));
  });

  it("puts both on the card of the first rules", () => {
    const text = card({ first: true, params: dec({ members: [MEMBER], fields: on }) });
    expect(text).toContain("Adding one coin at a price");
    expect(text).toContain("Written terms");
  });
});

describe("what is never folded away", () => {
  const both = (v: bigint, days = 86_400) => ({ assets: vec([lim({ at: v, period: v, total: v }), lim({ at: v, period: v, total: v })]), period_secs: u64(days) });
  const before = dec({ members: [MEMBER], fields: both(1n) });

  it("shows a new member and new written terms among many weighty changes, people first and money next", () => {
    const after = dec({ version: 2n, members: [MEMBER, HOLDER], fields: { ...both(2n), terms_hash: bytes(writtenHash("Ask first.")) } });
    const found = changes(before, after, () => "Bo");
    expect(found[0]).toMatchObject({ label: "Added", to: "Bo", risk: true });
    expect(found.at(-1)).toMatchObject({ title: "New written terms", label: "Written terms", from: "None", to: "new", risk: true });
    card({ before, params: after, holders: { holders: [] } });
    const lines = document.querySelector(".decide-changes")!.textContent!;
    expect(lines).toContain("Added");
    expect(lines).toContain("Written terms");
    expect(lines).not.toContain("more. Read every rule.");
  });

  it("names changed words as changed, and removed ones as removed", () => {
    const written = (text: string, version = 1n) => dec({ version, fields: { terms_hash: bytes(writtenHash(text)) } });
    expect(changes(written("A."), written("B.", 2n), (a) => a)).toEqual([{ title: "Change the written terms", label: "Written terms", from: "as before", to: "changed", risk: true }]);
    expect(changes(written("A."), dec({ version: 2n }), (a) => a)).toEqual([{ title: "Remove the written terms", label: "Written terms", from: "written", to: "none", risk: true }]);
  });
});

describe("names members wrote", () => {
  const boxed = () => [...document.querySelectorAll("bdi")].map((e) => e.textContent);

  it("keeps each name apart in the words of a proposal and of who is waited for", () => {
    card({ first: false, before: dec({ members: [MEMBER] }), params: dec({ version: 2n }), named: () => "‮Mallory",
      proposal: { members: [{ address: MEMBER, userId: "u-ada", approved: false }], approvalDeadline: "2027-01-07T00:00:00.000Z", hash: "ab".repeat(32), termsText: null } as never,
      nameOf: () => "‮Mallory" });
    expect(document.querySelector("h2 bdi")!.textContent).toBe("‮Mallory");
    expect(boxed().filter((t) => t === "‮Mallory").length).toBeGreaterThanOrEqual(4); // title, "Added", face and "waiting for"
    expect(document.querySelector("[role=status] bdi")!.textContent).toBe("‮Mallory");
  });

  it("keeps a name apart in an Activity title", () => {
    cleanup();
    const event = { seq: "1", kind: "MEMBER_JOINED", actor: "u-bo", occurredAt: "2026-12-24T10:00:00.000Z", payload: {} };
    render(<Activity groupId="g" events={[event as never]} names={() => "‮Bo"} />);
    expect(document.querySelector(".line-words bdi")!.textContent).toBe("‮Bo");
  });

  it("shows somebody else whose name is You with their username", () => {
    expect(apartFromReader("You", "mallory")).toBe("You (@mallory)");
    expect(apartFromReader(" you ", null)).toBe("you (another member)");
    expect(apartFromReader("Youssef", "y")).toBe("Youssef");
    const entry = baseEntries({ groupId: "g", me: "u-me", part: () => ({ kind: "none" }),
      members: [{ userId: "u-x", displayName: apartFromReader("You", "mallory"), smartAccount: null, role: "MEMBER" } as never],
      people: { data: { contacts: [], sentInvitations: [{ groupId: "g", invitationId: "i", expiresAt: "2999-01-01T00:00:00.000Z", person: { userId: "u-y", displayName: "You", username: "eve", photo: null } }] } } as never });
    expect(entry.map((e) => e.name)).toEqual(["You (@mallory)", "You (@eve)"]);
  });

  it("is so on a group's pages for a member named You", async () => {
    cleanup();
    const members = [{ userId: ME, displayName: "Ada", smartAccount: null, role: "CREATOR" }, { userId: BO, displayName: "You", username: "mallory", smartAccount: null, role: "MEMBER" }];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = String(input instanceof Request ? input.url : input);
      return /\/v1\/groups\/[^/]+$/.test(path)
        ? new Response(JSON.stringify({ group: { id: GROUP, chainGroupId: "11".repeat(32), name: "Flat", createdBy: ME }, members }), { headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ error: { code: "INTERNAL", requestId: "r" } }), { status: 500, headers: { "content-type": "application/json" } });
    });
    render(<GroupView groupId={GROUP} tab="members" me={ME} onAccessLost={() => {}} open={() => () => {}} />);
    await waitFor(() => expect(document.body.textContent).toContain("You (@mallory)"));
    fetch.mockRestore();
  });
});

describe("rules that allow more, before signing", () => {
  const DAY = 86_400;
  const before = dec({
    fields: {
      assets: vec([lim({ at: 100n, period: 200n, total: 500n, keep: 5000 }), lim({ at: 100n, period: 200n, total: 500n, keep: 5000 })]),
      pools: vec([map({ pool: address(POOL), wasm_hash: bytes("cc".repeat(32)), asset: u32(0), max_exposure_bps: u32(2000) })]),
    },
  });
  const after = dec({
    version: 2n,
    fields: {
      expires_at: u64(SECONDS + 366 * DAY),
      agent_expires_at: u64(SECONDS + 366 * DAY),
      assets: vec([lim({ at: 100n, period: 200n, total: 500n, keep: 4500 }), lim({ at: 100n, period: 200n, total: 500n, keep: 5000 })]),
      pools: vec([map({ pool: address(POOL), wasm_hash: bytes("cc".repeat(32)), asset: u32(0), max_exposure_bps: u32(3000) })]),
    },
  });

  it("marks the row that allows more on the card, also when the end of the rules moves", () => {
    const text = card({ before, params: after });
    expect(text).toMatch(/Most lent to [^%]*USDC Looser/);
    expect(text).toMatch(/Cash kept, USDC Looser/);
    expect(text).not.toMatch(/Rules end Looser/);
  });

  it("names them in the review too, and puts the dates after them", () => {
    cleanup();
    render(<RulesWords params={after} written={null} before={before} nameOf={(a) => a} now={NOW} />);
    const text = document.body.textContent!;
    expect(text).toMatch(/Looser than now: .*Cash kept, USDC/);
    expect(text.indexOf("Cash")).toBeLessThan(text.indexOf("Rules end"));
  });

  it("calls nothing looser that is tighter, a person, a word or a date", () => {
    const loose = (from: AssetParams, to: AssetParams) => changes(from, to, (a) => a).filter((c) => c.looser).map((c) => c.title);
    expect(loose(after, before)).toEqual([]);
    expect(loose(before, { ...before, members: before.members.slice(1) })).toEqual([]);
    expect(loose(before, { ...before, termsHash: "ab".repeat(32) })).toEqual([]);
    expect(loose(before, { ...before, agentExpiresAt: before.agentExpiresAt - 86_400n })).toEqual([]);
    expect(loose(before, { ...before, periodSecs: before.periodSecs / 2n }).length).toBeGreaterThan(0);
    expect(loose({ ...before, pools: [] }, before)).toEqual(["Lend to a new pool"]);
    // Whatever is looser is weighty, so it is never folded away.
    expect(changes(before, after, (a) => a).filter((c) => c.looser && !c.risk)).toEqual([]);
  });
});
