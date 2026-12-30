import { describe, expect, it } from "vitest";
import { checkAnswer } from "../../src/check/index.ts";
import { ENTRIES } from "../../src/knowledge/index.ts";
import { claudeSchema, LINES, LINE_NAMES, answerSchema, LOOK_MAX_AGE_MS, type Fact, type Line, type LookRecord } from "../../src/shapes/index.ts";
import { answer, codes, context, f, h, m, say } from "./kit.ts";

const ours = (line: string, ...refs: string[]) => ({ kind: "OURS", line, refs });
/** The kit's facts, with one of each state a line asks for. */
const with_ = (...more: Fact[]) => ({ ...context, facts: new Map([...context.facts, ...more.map((x) => [x.ref, x] as const)]) });
const inState = (i: number, label: Fact["label"], pending: string): Fact => ({ ...context.facts.get(f(2))!, ref: f(i), label, person: m(0), state: "UNFINISHED", pending }) as Fact;
const unconfirmed = inState(20, "PAYMENT", "UNCONFIRMED");
const unpaid = inState(21, "REQUEST_AMOUNT", "NOT_PAID");

describe("sentences of ours", () => {
  it("are true to a help passage that exists, and are in what Claude may choose", () => {
    for (const line of Object.values<Line>(LINES)) expect(ENTRIES.map((e) => e.id)).toContain(line.from);
    expect(JSON.stringify(claudeSchema(answerSchema))).toContain(LINE_NAMES[0]);
  });
  it("covers checking a form, turning Sync off, taking the yes back, and invoice payment state with matching help passages", () => {
    expect(LINES.CHECK_FORM_BEFORE_SIGNING.from).toBe("assistant.draft-check");
    expect(LINES.TURN_SYNC_OFF.from).toBe("assistant.switch-off");
    expect(LINES.TAKE_YES_BACK.from).toBe("assistant.withdraw-consent");
    expect(LINES.INVOICE_NOT_READ_AS_PAID.from).toBe("business.invoice-paid");
    expect(LINES.INVOICE_NOT_READ_AS_PAID.from).not.toBe("business.invoice-time");
  });
  it("are shown when nothing is asked of them, naming no fact", () => {
    for (const [name, line] of Object.entries<Line>(LINES)) if (!line.when && !line.absent) expect(codes(answer([ours(name)])), name).toEqual([]);
  });
  it("are refused under a name we did not write", () => expect(codes(answer([ours("YOU_MUST_PAY")]))).toEqual(["SHAPE"]));
  it("are shown only with a fact in the state they speak of", () => {
    const ctx = with_(unconfirmed, unpaid);
    const isolated = (rec: Fact) => ({ ...context, facts: new Map([[rec.ref, rec]]) });
    expect(codes(answer([ours("NOT_CONFIRMED_DO_NOT_RESEND", f(20))]), isolated(unconfirmed))).toEqual([]);
    expect(codes(answer([ours("REQUEST_NOT_READ_AS_PAID", f(21))]), isolated(unpaid))).toEqual([]);
    // With a different completed payment in context, a record sentence for f(20) is refused.
    expect(codes(answer([ours("NOT_CONFIRMED_DO_NOT_RESEND", f(20))]), ctx)).toContain("DONE_WITHOUT_RECORD");
    for (const block of [
      ours("NOT_CONFIRMED_DO_NOT_RESEND"), ours("NOT_CONFIRMED_DO_NOT_RESEND", f(2)), ours("REQUEST_NOT_READ_AS_PAID", f(20)),
      ours("WAS_NOT_DONE", f(20)), ours("PROPOSED_IS_NOT_IN_FORCE", f(3)),
    ]) expect(codes(answer([block]), ctx), JSON.stringify(block)).toContain("DONE_WITHOUT_RECORD");
  });
  it("that are always true lose a fact named beside them, and the answer is not asked for again", () => {
    for (const [name, line] of Object.entries<Line>(LINES)) {
      if (line.when || line.absent) continue;
      const checked = checkAnswer(answer([ours(name, f(2), f(3))]), context);
      expect(checked.ok && checked.answer.blocks, name).toEqual([{ kind: "OURS", line: name, refs: [] }]);
    }
    // One that was never read is still a fault.
    expect(codes(answer([ours("LENDING_CAN_LOSE", f(99))]))).toEqual(["UNKNOWN_REF"]);
  });
  it("are refused beside a fact that says otherwise", () => {
    const ctx = with_(unconfirmed);
    expect(codes(answer([ours("NOT_CONFIRMED_DO_NOT_RESEND", f(20), f(2))]), ctx)).toContain("DONE_WITHOUT_RECORD");
    const beside = { kind: "SENTENCE", text: `{{${f(2)}}} has been paid.`, refs: [f(2)] };
    expect(codes(answer([ours("NOT_CONFIRMED_DO_NOT_RESEND", f(20)), beside]), ctx)).toContain("DONE_WITHOUT_RECORD");
  });
});

describe("absence", () => {
  const NOW = "2026-12-25T12:00:00Z";
  const GROUP = "group-1";
  const look = (kind: LookRecord["kind"], more: Partial<LookRecord> = {}): LookRecord => ({
    kind, groupId: GROUP, span: "ALL", status: "WHOLE", readAt: NOW, count: 0, ...more,
  });
  const matched: Record<string, LookRecord[]> = {
    NO_PAYMENT_WAITING_SEEN: [look("GROUP_WAITING_WITHDRAWALS"), look("GROUP_HISTORY", { scope: "ANY" })],
    NO_OWN_PAYMENT_WAITING_SEEN: [look("MY_UNFINISHED", { groupId: null })],
    NO_UNPAID_REQUEST_SEEN: [look("MY_REQUESTS", { groupId: null })],
    NO_SIGNATURE_WAITING_SEEN: [look("GROUP_PROPOSED_RULES"), look("GROUP_RULE_SIGNATURES"), look("GROUP_HISTORY", { scope: "ANY" })],
    NO_OWN_SIGNATURE_WAITING_SEEN: [look("MY_UNFINISHED", { groupId: null })],
    NO_DEBT_SEEN: [look("GROUP_DEBT")],
    NO_PROPOSED_RULE_SEEN: [look("GROUP_PROPOSED_RULES")],
  };
  const nothing = (line: string, records: Fact[], looks: LookRecord[] = matched[line] ?? [], groupId: string | null = GROUP, now = NOW) =>
    codes(answer([ours(line)]), {
      ...context,
      groupId,
      now,
      looks,
      facts: new Map(records.map((x) => [x.ref, x])),
    });
  const fact = (label: Fact["label"], more: Partial<Fact> = {}) => ({ ...context.facts.get(f(2))!, label, ...more }) as Fact;
  const cash = fact("GROUP_CASH");
  const held = { kind: "MONEY", atoms: "0" } as const;

  it.each([
    ["NO_PAYMENT_WAITING_SEEN", fact("PAYMENT", { state: "UNFINISHED", pending: "UNCONFIRMED" } as Partial<Fact>)],
    ["NO_PAYMENT_WAITING_SEEN", fact("WAITING_WITHDRAWALS", { assetId: null, value: { kind: "COUNT", count: 1 } })],
    ["NO_OWN_PAYMENT_WAITING_SEEN", fact("PAYMENT", { state: "UNFINISHED", pending: "UNCONFIRMED" } as Partial<Fact>)],
    ["NO_UNPAID_REQUEST_SEEN", fact("REQUEST_AMOUNT", { state: "UNFINISHED", pending: "NOT_PAID" } as Partial<Fact>)],
    ["NO_SIGNATURE_WAITING_SEEN", fact("RULE_PROPOSED")],
    ["NO_OWN_SIGNATURE_WAITING_SEEN", fact("PAYMENT", { state: "UNFINISHED", pending: "SIGNATURE" } as Partial<Fact>)],
    ["NO_DEBT_SEEN", fact("GROUP_DEBT")],
    ["NO_PROPOSED_RULE_SEEN", fact("RULE_PROPOSED")],
  ] as const)("is said by %s only when matching look-ups ran whole and fresh and none shows the thing", (line, against) => {
    expect(nothing(line, [cash])).toEqual([]);
    expect(nothing(line, [cash], [])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing(line, [cash, { ...against, ref: f(30) }])).toEqual(["DONE_WITHOUT_RECORD"]);
  });

  it("refuses NO_PAYMENT_WAITING_SEEN when only the cash or partial look-ups ran", () => {
    expect(nothing("NO_PAYMENT_WAITING_SEEN", [cash], [look("GROUP_CASH")])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_PAYMENT_WAITING_SEEN", [cash], [look("GROUP_WAITING_WITHDRAWALS")])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_PAYMENT_WAITING_SEEN", [cash], [look("GROUP_WAITING_WITHDRAWALS"), look("GROUP_HISTORY", { scope: "DEPOSITS" })])).toEqual(["DONE_WITHOUT_RECORD"]);
  });

  it("keeps general and own absence lines strictly separate", () => {
    const ownOnly = [look("MY_UNFINISHED", { groupId: null })];
    const groupPayments = [look("GROUP_WAITING_WITHDRAWALS"), look("GROUP_HISTORY", { scope: "ANY" })];
    const groupSigs = [look("GROUP_PROPOSED_RULES"), look("GROUP_RULE_SIGNATURES"), look("GROUP_HISTORY", { scope: "ANY" })];

    // After only the own look-up (even in a group question): general sentences are refused, own ones allowed.
    expect(nothing("NO_PAYMENT_WAITING_SEEN", [], ownOnly, GROUP)).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_SIGNATURE_WAITING_SEEN", [], ownOnly, GROUP)).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_OWN_PAYMENT_WAITING_SEEN", [], ownOnly, GROUP)).toEqual([]);
    expect(nothing("NO_OWN_SIGNATURE_WAITING_SEEN", [], ownOnly, GROUP)).toEqual([]);

    // After only group look-ups: sentences about "yours" are refused.
    expect(nothing("NO_OWN_PAYMENT_WAITING_SEEN", [], groupPayments, GROUP)).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_OWN_SIGNATURE_WAITING_SEEN", [], groupSigs, GROUP)).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_UNPAID_REQUEST_SEEN", [], groupPayments, GROUP)).toEqual(["DONE_WITHOUT_RECORD"]);

    // Wording makes scope explicit.
    expect(LINES.NO_OWN_PAYMENT_WAITING_SEEN.text).toBe("I see nothing of yours waiting to be paid in what I read");
    expect(LINES.NO_OWN_SIGNATURE_WAITING_SEEN.text).toBe("I see nothing waiting for your signature in what I read");
    expect(LINES.NO_UNPAID_REQUEST_SEEN.text).toBe("I see no unpaid request of yours in what I read");
  });

  it("refuses an absence line when a required look-up failed, was cut short, covered a limited span, is for another group, or is old", () => {
    const stale = new Date(Date.parse(NOW) - LOOK_MAX_AGE_MS - 1_000).toISOString();
    expect(nothing("NO_DEBT_SEEN", [], [look("GROUP_DEBT", { status: "FAILED" })])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_DEBT_SEEN", [], [look("GROUP_DEBT", { status: "CUT" })])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_DEBT_SEEN", [], [look("GROUP_DEBT", { span: "LIMITED" })])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_DEBT_SEEN", [], [look("GROUP_DEBT", { groupId: "other-group" })])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_DEBT_SEEN", [], [look("GROUP_DEBT", { readAt: stale })])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_OWN_PAYMENT_WAITING_SEEN", [], [look("MY_UNFINISHED", { groupId: null, status: "CUT" })], null)).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_UNPAID_REQUEST_SEEN", [], [look("MY_REQUESTS", { groupId: null, status: "FAILED" })], null)).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(nothing("NO_UNPAID_REQUEST_SEEN", [], [look("MY_REQUESTS", { groupId: null })], null)).toEqual([]);
  });

  it("of a debt holds beside a debt that reads as nothing", () => expect(nothing("NO_DEBT_SEEN", [fact("GROUP_DEBT", { value: held })])).toEqual([]));
  it.each([
    "Nobody else has to sign anything.", "There is no payment waiting.", "No debt is recorded.", "The vault pays the boiler bill.",
    "The app sends your share to the landlord.", "The agent is lending the rent money.", "A payment goes to the landlord every month.",
  ])("and how Sync works are never the model's own words: %s", (text) => {
    expect(say(text, [h(0)])).toContain("DONE_WITHOUT_RECORD");
    expect(codes(answer([{ kind: "SENTENCE", text, refs: [f(0)] }]))).toContain("DONE_WITHOUT_RECORD");
  });
  it.each([`There is no payment of {{${f(0)}}} waiting.`, `{{${f(2)}}} was not paid.`])("is not said beside a figure: %s", (text) =>
    expect(say(text, [f(0), f(2)].filter((ref) => text.includes(ref)))).toContain("DONE_WITHOUT_RECORD"));
});

describe("a figure said to be for somebody", () => {
  const F = `{{${f(0)}}}`;
  it("is shown as a figure", () => expect(say(`The cash is ${F}.`, [f(0)])).toEqual([]));
  it.each([`The cash of ${F} is for you.`, `The bill of ${F} is for the members.`, `The rent of ${F} is on your share.`])(
    "is not Sync's to put on them: %s", (text) => expect(say(text, [f(0)])).toContain("DONE_WITHOUT_RECORD"));
});

describe("a burden on somebody", () => {
  it.each([
    "A share of the boiler bill is for every member.", "A loss is on the members.", "Any member is responsible for the boiler.",
    "Each person has a share of the bill to cover.", "A share of the bill is yours.", "The boiler is a matter for each member.", "A boiler bill is for the flat.", "A roommate covers the boiler.",
  ])("is not Sync's to say: %s", (text) => expect(say(text, [h(0)])).toContain("DONE_WITHOUT_RECORD"));
});

describe("a figure beside a name", () => {
  it("is that member's own, so nobody is given another's money", () => {
    const theirs: Fact = { ...context.facts.get(f(2))!, ref: f(22), label: "GROUP_CASH" };
    const own: Fact = { ...theirs, ref: f(23), label: "MEMBER_SHARE", person: m(0) };
    const named = (ref: string) => codes(answer([{ kind: "SENTENCE", text: `{{${m(0)}}} holds {{${ref}}}.`, refs: [...new Set([ref, f(23)])] }]), with_(theirs, own));
    expect(named(f(22))).toContain("DONE_WITHOUT_RECORD");
    expect(named(f(23))).not.toContain("DONE_WITHOUT_RECORD");
  });
});
