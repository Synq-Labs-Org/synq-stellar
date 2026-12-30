// @vitest-environment jsdom
/**
 * LOCAL_UNIT. Add money and the rules form opened from a card: filled only with what the server worked out from the
 * person's own words, checked by the form as if typed, and nothing proposed, signed or sent by the filling.
 */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import type { AssetTermsDto } from "@sync-stellar/schemas";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Draft } from "../src/lib/asset-groups-rules.ts";
import { setReviewedPools } from "../src/lib/asset-groups-terms.ts";
import { useRulesFill } from "../src/lib/draft-rules.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { RulesForm } from "../src/views/asset-groups/RulesForm.tsx";
import { GroupView } from "../src/views/Group.tsx";
import { MEMBER, POOL } from "./asset-groups-fixtures.ts";
import { active, asked, click, group, HASH, ME, on, page, proposalOperation, RULES, SOURCES, useScreens, user, version } from "./asset-groups-screens-kit.tsx";
import { firstParams } from "./asset-groups-terms-fixtures.ts";
import { amountFilled, coinFilled, deposit, gone, keep, REF, ruleField, rules, said } from "./draft-fixtures.ts";
import { GROUP, json, OTHER, refusal } from "./helpers.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

useScreens();
afterEach(() => { setReviewedPools(null); });

const DRAFTS = /\/v1\/assistant\/drafts\//;
const text = () => document.body.textContent!;
const says = (words: string) => waitFor(() => expect(text()).toContain(words));
const changes = () => asked.filter((a) => a.method !== "GET");
const reads = () => asked.filter((a) => DRAFTS.test(a.path));
const reply = (draft: unknown) => on("GET", DRAFTS, () => json(draft));
function held(draft: unknown) {
  let release = () => {};
  const promise = new Promise<Response>((done) => { release = () => done(json(draft)); });
  on("GET", DRAFTS, () => promise);
  return () => act(async () => { release(); await promise; });
}

/* ---- adding money ---- */

const usdcOnly = { mode: "USDC_ONLY" as const, assets: [{ asset: "USDC" as const, contract: TOKENS.USDC }] };
const openAdd = (over = {}) => { location.hash = `#/g/${GROUP}/funding?draft=${REF}`; page("add", over); };
const field = (name: string) => screen.getByRole<HTMLInputElement>("textbox", { name });

describe("add money, opened from a card", () => {
  it("fills the amount written, with the words beside it, and prepares nothing", async () => {
    reply(deposit(GROUP));
    openAdd(usdcOnly);
    await waitFor(() => expect(field("Amount in USDC").value).toBe("50"));
    expect(text()).toContain("You wrote “50”");
    expect(text()).toContain("Filled from what you wrote");
    expect(location.hash).toBe(`#/g/${GROUP}/funding`);
    expect(changes()).toEqual([]);
    expect(reads()).toHaveLength(1);
  });

  it("in a group of both coins fills only the coin written: the other is filled by the person's own press", async () => {
    reply(deposit(GROUP));
    openAdd();
    await waitFor(() => expect(field("USDC, at most").value).toBe("50"));
    expect(field("XLM, at most").value).toBe("");
    expect(text()).toContain("This group takes both coins together");
    await click("Fill in the XLM that goes with it");
    // 4,000 XLM held to 1,000 USDC: the form's own proportion.
    expect(field("XLM, at most").value).toBe("200");
    expect(field("USDC, at most").value).toBe("50");
    expect(changes()).toEqual([]);
  });

  it.each([
    ["a coin the group does not hold", deposit(GROUP, { coin: coinFilled("XLM", "xlm") })],
    ["another group's draft", deposit(OTHER)],
    ["no amount", deposit(GROUP, { amount: { filled: false, why: "NOT_NAMED", sentence: "No amount is written." } })],
  ])("fills nothing for %s, and says so", async (_what, draft) => {
    reply(draft);
    openAdd(usdcOnly);
    await says("illed");
    await waitFor(() => expect(text()).not.toContain("Reading what you wrote"));
    expect(field("Amount in USDC").value).toBe("");
    expect(text()).toMatch(/Nothing is filled in/);
  });

  it("opens empty with the server's sentence", async () => {
    reply(gone("DEPOSIT", GROUP, "This has run out.", "ENDED"));
    openAdd(usdcOnly);
    await says("This has run out.");
    expect(field("Amount in USDC").value).toBe("");
  });

  it("says it could not be filled when the read fails", async () => {
    on("GET", DRAFTS, () => refusal("INTERNAL", 500));
    openAdd(usdcOnly);
    await says("This form could not be filled. Nothing is filled in.");
    expect(field("Amount in USDC").value).toBe("");
  });

  it("fills nothing over what was typed", async () => {
    const release = held(deposit(GROUP));
    openAdd(usdcOnly);
    await says("Reading what you wrote");
    await user().type(await screen.findByRole("textbox", { name: "Amount in USDC" }), "7");
    await release();
    await says("You had already started, so nothing was filled in.");
    expect(field("Amount in USDC").value).toBe("7");
  });

  it("says on the review that the amount was filled from what was written", async () => {
    reply(deposit(GROUP, { amount: amountFilled("500000000", "50") }));
    openAdd(usdcOnly);
    await waitFor(() => expect(field("Amount in USDC").value).toBe("50"));
    on("POST", /\/deposits$/, () => refusal("CAPABILITY_UNAVAILABLE", 503));
    await waitFor(() => expect(screen.getByRole("button", { name: "Review" }).hasAttribute("disabled")).toBe(false));
    await click("Review");
    await says("Filled fromwhat you wrote");
  });
});

/* ---- rules ---- */

const openRules = () => { location.hash = `#/g/${GROUP}/mandate?draft=${REF}`; page("rules"); };
const row = (name: RegExp) => screen.getByRole("button", { name }).closest("li")!;
const submit = () => document.querySelector<HTMLButtonElement>('.rules-actions button[type="submit"]')!;
const cashDraft = () => rules(GROUP, RULES, [ruleField(keep(3000), [said("keep 30% in cash")])], [keep(3000)]);

describe("the rules form, opened from a card", () => {
  it("fills what was written, marks it as changed, shows the words and proposes nothing", async () => {
    reply(cashDraft());
    openRules();
    await says("You wrote “keep 30% in cash”");
    const keptRow = within(screen.getByRole("list", { name: "What the agent may do with USDC" })).getByText("Always keep in cash").closest("li")!;
    expect(keptRow.textContent).toContain("30%");
    expect(keptRow.querySelector("s")!.textContent).toBe("was 0%");
    expect(keptRow.textContent).toContain("You wrote “keep 30% in cash”");
    expect(submit().textContent).toBe("1 change");
    expect(location.hash).toBe(`#/g/${GROUP}/mandate`);
    expect(changes()).toEqual([]);
    // Read once: the passkey was not asked and nothing was prepared.
    expect(reads()).toHaveLength(1);
  });

  it("leaves a disputed field as it is, shows every figure with whose it is, and takes one only on a press", async () => {
    reply(rules(GROUP, RULES, [ruleField(keep(3000), [
      said("keep 30% in cash", keep(3000)),
      said("Keep 50% in cash", keep(5000), { who: "MEMBER", name: "Bo" }),
    ], { filled: false, why: "DIFFERENT", sentence: "Different figures were written. Nothing was chosen for you." })], []));
    openRules();
    await says("Different figures were written. Nothing was chosen for you.");
    expect(text()).toContain("Bo wrote “Keep 50% in cash” · 24 Dec");
    expect(text()).toContain("You wrote “keep 30% in cash” · 24 Dec");
    expect(text()).toContain("Nothing is filled in");
    expect(submit().textContent).toBe("No changes");
    await click("Use 50%");
    expect(submit().textContent).toBe("1 change");
    expect(text()).toContain("50%");
    expect(changes()).toEqual([]);
  });

  it.each([
    ["another rule", keep(5000, "XLM")],
    ["a days figure", { from: "message", rule: "agentDays", days: 30 } as const],
  ])("offers no button for %s than the field's", async (_what, offer) => {
    reply(rules(GROUP, RULES, [ruleField(keep(3000), [said("something", offer)], { filled: false, why: "UNSURE", sentence: "Unsure." })], []));
    openRules();
    await says("Unsure.");
    expect(screen.queryByRole("button", { name: /^Use / })).toBeNull();
  });

  it("shows and counts the days the agent may act, which the form otherwise keeps to itself", async () => {
    const days = { from: "message", rule: "agentDays", days: 30 } as const;
    reply(rules(GROUP, RULES, [ruleField(days, [said("let the agent act for 30 days")])], [days]));
    openRules();
    await says("You wrote “let the agent act for 30 days”");
    expect(row(/The agent may act for/).textContent).toContain("30 days");
    expect(submit().textContent).toBe("1 change");
    expect(submit().disabled).toBe(false);
  });

  it("adds the reviewed pool for a share of it, in sight", async () => {
    setReviewedPools([{ pool: POOL, codeHash: "5c".repeat(32), coins: [TOKENS.USDC] }]);
    const lend = { from: "message", rule: "poolShareBps", coin: "USDC", pool: POOL, bps: 4000 } as const;
    reply(rules(GROUP, RULES, [ruleField(lend, [said("lend at most 40% to the pool")])], [lend]));
    openRules();
    await says("You wrote “lend at most 40% to the pool”");
    expect(within(screen.getByRole("list", { name: "Lending pools" })).getByText(/Lending pool · USDC/).closest("li")!.textContent).toContain("up to 40%");
  });

  it("shows both coins when both are filled, so that nothing filled is out of sight", async () => {
    reply(rules(GROUP, RULES, [ruleField(keep(3000), [said("keep 30% in cash")]), ruleField(keep(3000, "XLM"), [said("keep 30% in cash")])], [keep(3000), keep(3000, "XLM")]));
    openRules();
    await says("You wrote “keep 30% in cash”");
    for (const coin of ["USDC", "XLM"]) expect(screen.getByRole("list", { name: `What the agent may do with ${coin}` }).hidden).toBe(false);
    expect(submit().textContent).toBe("2 changes");
  });

  it("warns plainly when one move is allowed to be more than a whole period", async () => {
    const once = { from: "message", rule: "maxAction", coin: "USDC", atoms: "1000000000" } as const;
    const period = { from: "message", rule: "maxPeriodSpend", coin: "USDC", atoms: "500000000" } as const;
    reply(rules(GROUP, RULES, [ruleField(once, [said("at most 100 usdc at once")]), ruleField(period, [said("50 usdc a day")])], [once, period]));
    openRules();
    await says("At once (100 USDC) is more than one period allows (50 USDC).");
    // Not refused: the form still lets the person go on, having said it.
    expect(submit().disabled).toBe(false);
  });

  it("warns of the same when it is typed by hand", async () => {
    location.hash = `#/g/${GROUP}/mandate`;
    page("rules");
    await click("Change the rules");
    await user().click(screen.getAllByRole("button", { name: /At once/ })[0]!);
    const once = screen.getByRole("textbox", { name: "Most in one action, USDC" });
    await user().clear(once);
    await user().type(once, "100");
    await says("At once (100 USDC) is more than one period allows (0 USDC).");
    expect(reads()).toEqual([]);
  });

  it.each([
    ["the rules in force are others now", () => rules(GROUP, HASH, [ruleField(keep(3000), [said("keep 30% in cash")])], [keep(3000)]), "The group's rules have changed since this was made. Nothing is filled in."],
    ["there is a change no field speaks of", () => rules(GROUP, RULES, [ruleField(keep(3000), [said("keep 30% in cash")])], [keep(3000), keep(9000, "XLM")]), "This form could not be filled. Nothing is filled in."],
    ["a field says filled and has no change", () => rules(GROUP, RULES, [ruleField(keep(3000), [said("keep 30% in cash")])], []), "This form could not be filled. Nothing is filled in."],
    ["the draft is another group's", () => rules(OTHER, RULES, [ruleField(keep(3000), [said("keep 30% in cash")])], [keep(3000)]), "This form could not be filled. Nothing is filled in."],
    ["the draft is over", () => gone("RULES", GROUP, "The group's rules have changed since this was made.", "RULES_CHANGED"), "The group's rules have changed since this was made."],
  ])("opens with nothing filled when %s", async (_what, draft, sentence) => {
    reply(draft());
    openRules();
    await says(sentence);
    expect(submit().textContent).toBe("No changes");
    expect(text()).not.toContain("You wrote");
    expect(changes()).toEqual([]);
  });

  it("fills nothing over what was typed", async () => {
    const release = held(cashDraft());
    openRules();
    await says("Reading what you wrote");
    await user().click((await screen.findAllByRole("button", { name: /At once/ }))[0]!);
    const once = screen.getByRole("textbox", { name: "Most in one action, USDC" });
    await user().clear(once);
    await user().type(once, "5");
    await release();
    await says("You had already started, so nothing was filled in.");
    expect((screen.getByRole("textbox", { name: "Most in one action, USDC" }) as HTMLInputElement).value).toBe("5");
    expect(text()).not.toContain("You wrote");
  });

  it("does not open a form that could not be opened by hand", async () => {
    const proposal = { ...version(2), hash: HASH, members: [{ address: "C".concat("A".repeat(55)), userId: ME, approved: false }] };
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, hash: RULES }, proposal }));
    reply(cashDraft());
    openRules();
    await says("Rules are already waiting to be signed, so the form was not opened.");
    expect(document.querySelector("form.rules-form")).toBeNull();
    expect(changes()).toEqual([]);
  });

  it("goes on by the person's own press to the same review as by hand, with the filled values", async () => {
    const params = firstParams({ version: 2n });
    on("POST", /\/terms$/, () => json(proposalOperation(params)));
    reply(cashDraft());
    openRules();
    await says("You wrote “keep 30% in cash”");
    expect(changes()).toEqual([]);
    await user().click(submit());
    await waitFor(() => expect(changes()).toHaveLength(1));
    expect((changes()[0]!.body as { limits: { USDC: { minLiquidBps: number } } }).limits.USDC.minLiquidBps).toBe(3000);
  });
});

/* ---- the first rules, which are chosen in getting started ---- */

describe("a draft of the first rules", () => {
  const openGroup = (founders: string[] = [MEMBER]) => {
    on("GET", /\/asset-vault$/, () => json(group({ founders })));
    on("GET", new RegExp(`/v1/groups/${GROUP}$`), () => json({ group: { id: GROUP, chainGroupId: HASH, name: "Flat", createdBy: ME }, members: [{ userId: ME, displayName: "Ada", smartAccount: MEMBER, role: "CREATOR" }] }));
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: null, proposal: null }));
    // Nobody holds anything yet: the group is in getting started.
    on("GET", /\/balances$/, () => json({
      groupId: GROUP, ledger: 1, mode: "MIXED", baseAsset: "USDC", totalShares: "0", lockedShares: "0", positions: [],
      assets: (["USDC", "XLM"] as const).map((asset) => ({ asset, heldAtoms: "0", cashAtoms: "0", reservedExitAtoms: "0", inPoolsAtoms: "0" })),
      me: { sharesAtoms: "0", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } }, value: { status: "UNAVAILABLE", asset: "USDC", reason: "no price", prices: [] },
    }));
    reply(rules(GROUP, null, [ruleField(keep(3000), [said("keep 30% in cash")])], [keep(3000)]));
    location.hash = `#/g/${GROUP}/mandate?draft=${REF}`;
    render(<GroupView groupId={GROUP} tab="mandate" me={ME} onAccessLost={() => {}} open={() => () => {}} />);
  };

  it("opens the editor filled, and the review says where the figure came from", async () => {
    on("POST", /\/terms$/, () => json(proposalOperation(firstParams())));
    openGroup();
    await says("You wrote “keep 30% in cash”");
    expect(screen.getByRole("dialog", { name: "Choose what the agent may do" })).toBeTruthy();
    expect(location.hash).toBe(`#/g/${GROUP}/mandate?start=editor`);
    expect(changes()).toEqual([]);
    expect(reads()).toHaveLength(1);
    await click("Review");
    await screen.findByRole("heading", { name: "Your first rules" });
    expect(changes()).toEqual([]);
    await click("Propose and sign");
    await waitFor(() => expect(changes()).toHaveLength(1));
    expect((changes()[0]!.body as { limits: { USDC: { minLiquidBps: number } } }).limits.USDC.minLiquidBps).toBe(3000);
    await says("Filled fromwhat you wrote");
  });

  it("is not opened for someone who may not propose them", async () => {
    openGroup(["C".concat("B".repeat(55))]);
    await says("These rules cannot be changed from here, so the form was not opened.");
    expect(document.querySelector("form.rules-form")).toBeNull();
    expect(changes()).toEqual([]);
  });
});

/* ---- rules that change while a filled form is open ---- */

function Filled({ from }: { from: AssetTermsDto }) {
  const [kept, setKept] = useState<Draft>();
  const [read] = useState(() => ({ state: "read" as const, draft: cashDraft() }));
  const fill = useRulesFill({ read, groupId: GROUP, mode: "MIXED", from, now: Date.now(), put: setKept });
  return <RulesForm mode="MIXED" from={from} pricedDeployed={false} onPropose={() => {}} onCancel={() => {}} asked={fill.asked}
    {...(kept ? { draft: kept } : {})} onDraft={(next) => { fill.touched(); setKept(next); }} />;
}

describe("rules that take force while the filled form is open", () => {
  const before = { ...active, hash: RULES } as AssetTermsDto;
  const after = { ...active, hash: HASH } as AssetTermsDto;

  it("starts again from them when nothing was typed", async () => {
    const view = render(<Filled from={before} />);
    await says("You wrote “keep 30% in cash”");
    view.rerender(<Filled from={after} />);
    await says("The group's rules have changed since this was made. Nothing is filled in.");
    expect(submit().textContent).toBe("No changes");
    expect(text()).not.toContain("You wrote");
  });

  it("keeps what was typed and says to check it", async () => {
    const view = render(<Filled from={before} />);
    await says("You wrote “keep 30% in cash”");
    await user().click(screen.getAllByRole("button", { name: /At once/ })[0]!);
    await user().type(screen.getByRole("textbox", { name: "Most in one action, USDC" }), "1");
    view.rerender(<Filled from={after} />);
    await says("The group's rules have changed since this was filled. Check every figure.");
    expect(submit().textContent).toBe("2 changes");
  });
});
