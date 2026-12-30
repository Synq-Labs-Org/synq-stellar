import { describe, expect, it } from "vitest";
import { checkAnswer, showAnswer, type ShowLookup } from "../../src/check/index.ts";
import { CLOSING_LINES, type Fact } from "../../src/shapes/index.ts";
import { answer, c, context, d, f, h, m, sentence, w } from "./kit.ts";

const NOW = "2026-12-25T13:00:00Z";
const messageId = "11111111-1111-4111-8111-111111111111";
const names: Record<string, string> = { [m(0)]: "Ravi\u202e\n Kumar", [m(1)]: "\u200b" };
const look: ShowLookup = {
  facts: context.facts,
  personName: (ref) => names[ref],
  message: (ref) => (ref === c(0) ? { messageId, name: "Ravi", at: NOW, text: "rent is 500\u202e USDC" } : undefined),
  passage: (ref) => (ref === h(0) ? { title: "Leaving", text: "You can ask for your share." } : undefined),
  wishOwnerName: (ref) => (ref === w(0) ? "Asha" : undefined),
  messagesRead: 2,
  draft: (ref) => (ref === d(0) ? { ref: d(0), endsAt: NOW, fields: { kind: "DEPOSIT", coin: null, amount: null } } : undefined),
};
const show = (raw: unknown) => {
  const checked = checkAnswer(raw, context);
  if (!checked.ok) throw new Error(JSON.stringify(checked.failures));
  return showAnswer({ answer: checked.answer, now: NOW, catchUp: null, searched: [], reason: null }, look);
};

describe("values put in by code", () => {
  it("prints each figure with its label, source and time, and each name from our records", () => {
    const shown = show(answer([sentence(`{{${m(0)}}} holds {{${f(6)}}}.`, [f(6), h(0)]), { kind: "QUOTE", message: c(0) }, { kind: "HELP", passage: h(0) }],
      { unknown: [f(5)], buttons: [{ kind: "SOURCE", message: c(0) }, { kind: "DRAFT", draft: d(0) }, { kind: "SCREEN", screen: "LEAVE" }] }));
    const printed = "412.50 USDC · share of Ravi Kumar · ledger 12:04";
    expect(shown!.blocks[0]).toEqual({
      kind: "SENTENCE",
      parts: [{ kind: "PERSON", person: m(0), name: "Ravi Kumar" }, { kind: "TEXT", text: " holds " }, { kind: "FACT", fact: f(6), printed }, { kind: "TEXT", text: "." }],
      sources: [{ kind: "FACT", printed, value: "412.50 USDC", what: "share of Ravi Kumar", source: "ledger", at: "2026-12-25T12:04:30Z", state: "OK" }, { kind: "HELP", title: "Leaving" }],
    });
    expect(shown!.blocks[1]).toEqual({ kind: "QUOTE", messageId, name: "Ravi", at: NOW, text: "rent is 500 USDC" });
    expect(shown!.blocks[2]).toEqual({ kind: "HELP", title: "Leaving", text: "You can ask for your share." });
    expect(shown!.unknown).toEqual(["not known · lending rate, test money (USDC) · ledger 12:04"]);
    expect(shown!.buttons).toHaveLength(3);
  });
  it("closes with the fixed line only when code asks for it, and never on the model's word", () => {
    const given = { kind: "SENTENCE" as const, text: "The group waits.", refs: [h(0)] };
    const input = { answer: { outcome: "ANSWER" as const, ask: "NOTHING" as const, unknown: [], buttons: [], blocks: [given] }, now: NOW, catchUp: null, searched: [], reason: null };
    expect(showAnswer(input, look)!.closing).toBeNull();
    expect(showAnswer({ ...input, closing: "NO_ADVICE" }, look)!.closing).toBe("NO_ADVICE");
    expect(CLOSING_LINES.NO_ADVICE).toBe("Sync doesn't give advice. That choice is yours.");
    expect(checkAnswer(answer([sentence("The group waits.", [h(0)])], { closing: "NO_ADVICE" }), context).ok).toBe(false);
  });
  it("never leaves a name empty", () => {
    const shown = show(answer([{ kind: "QUOTE", message: c(1) }]));
    expect(shown).toBeNull();
    const only = showAnswer({ answer: { outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [], blocks: [{ kind: "SENTENCE", text: `{{${m(1)}}} asked.`, refs: [c(0)] }] }, now: NOW, catchUp: null, searched: [], reason: null }, look);
    expect(only!.blocks[0]).toMatchObject({ parts: [{ name: "a member" }, { text: " asked." }] });
  });
  it("prints amount, coin, counterpart and day on record sentences", () => {
    const cancelled = { ...context.facts.get(f(2))!, ref: f(20), label: "PAYMENT" as const, person: m(0), readAt: "2026-12-24T09:00:00Z", state: "UNFINISHED" as const, pending: "CANCELLED" as const } as Fact;
    const ctx = { ...context, facts: new Map([[cancelled.ref, cancelled]]) };
    const checked = checkAnswer(answer([{ kind: "OURS", line: "WAS_NOT_DONE", refs: [cancelled.ref] }]), ctx);
    if (!checked.ok) throw new Error(JSON.stringify(checked.failures));
    const shown = showAnswer({ answer: checked.answer, now: NOW, catchUp: null, searched: [], reason: null }, { ...look, facts: ctx.facts });
    expect(shown!.blocks[0]).toMatchObject({ parts: [{ kind: "TEXT", text: "The payment of 412.50 USDC to Ravi Kumar on 24 Dec was not done." }] });
  });

  it("shows nothing when something it names is gone", () => {
    expect(show(answer([{ kind: "QUOTE", message: c(1) }]))).toBeNull();
  });
});

describe("nothing seen", () => {
  it("ends with the counts and oldest time from the matching look-ups, not unrelated facts", () => {
    const records = new Map([[f(0), { ...context.facts.get(f(0))!, readAt: "2026-12-24T09:00:00Z" }], [f(9), context.facts.get(f(9))!]]);
    const looks = [
      { kind: "GROUP_WAITING_WITHDRAWALS" as const, groupId: "g1", span: "ALL" as const, status: "WHOLE" as const, readAt: "2026-12-25T12:58:00Z", count: 1, messages: 0 },
      { kind: "GROUP_HISTORY" as const, groupId: "g1", span: "ALL" as const, scope: "ANY" as const, status: "WHOLE" as const, readAt: "2026-12-25T12:57:00Z", count: 3, messages: 0 },
    ];
    const checked = checkAnswer(answer([{ kind: "OURS", line: "NO_PAYMENT_WAITING_SEEN", refs: [] }]), {
      ...context, facts: records, groupId: "g1", now: NOW, looks,
    });
    if (!checked.ok) throw new Error(JSON.stringify(checked.failures));
    const shown = showAnswer({ answer: checked.answer, now: NOW, catchUp: null, searched: [], reason: null }, {
      ...look, facts: records, messagesRead: 12, groupId: "g1", looks,
    });
    expect(shown!.blocks[0]).toMatchObject({ parts: [{ kind: "TEXT", text: "I see no payment waiting in what I read (records: 4, messages: 0, read at 12:57)." }] });
    expect(showAnswer({ answer: checked.answer, now: NOW, catchUp: null, searched: [], reason: null }, {
      ...look, facts: records, messagesRead: 12, groupId: "g1", looks: [],
    })).toBeNull();
  });
});
