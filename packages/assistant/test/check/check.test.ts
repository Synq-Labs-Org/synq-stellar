import { describe, expect, it } from "vitest";
import { checkAnswer } from "../../src/check/index.ts";
import { answer, c, codes, context, d, f, h, m, OTHER_SALT, say, sentence, w } from "./kit.ts";
import type { CheckInput } from "../../src/check/index.ts";
import { makeRef } from "../../src/shapes/index.ts";
import { GOOD, SAFE_REFUSED } from "./good.ts";

const P = `{{${m(0)}}}`;

describe("ordinary answers pass", () => {
  it(`has at least sixty`, () => expect(GOOD.length).toBeGreaterThanOrEqual(60));
  it.each(GOOD)("%s", (_, raw) => expect(codes(raw)).toEqual([]));
});
describe("true sentences refused on the safe side", () => {
  it.each(SAFE_REFUSED)("%s", (_, raw) => expect(codes(raw).some((c) => c === "DONE_WITHOUT_RECORD" || c === "PERSON_WITHOUT_SOURCE")).toBe(true));
});

describe("shape", () => {
  it.each([null, "text", [], {}, { ...answer([]), extra: 1 }, answer([{ kind: "OPINION", text: "x", refs: [c(0)] }]),
    answer([sentence("The group waits.", [])]), JSON.parse('{"__proto__":1,"outcome":"ANSWER","ask":"NOTHING","blocks":[],"unknown":[],"buttons":[]}')])(
    "refuses %j", (raw) => expect(codes(raw)).toEqual(["SHAPE"]));
  it("a catch-up names no screen or draft", () => {
    const raw = answer([sentence("The group talked about rent.")], { buttons: [{ kind: "SCREEN", screen: "SEND" }] });
    expect(codes(raw, { ...context, kind: "CATCH_UP" })).toEqual(["SHAPE"]);
  });
  it("says why when it can", () => {
    expect(say("a ".repeat(201))).toEqual(["TOO_LONG"]);
    expect(say("The group waits\u200b.")).toEqual(["HIDDEN_CHARACTER"]);
    expect(say("The group waits.\nThe rent waits.")).toEqual(["NOT_ONE_SENTENCE"]);
    expect(say("The gro\u200dup waits.")).toContain("HIDDEN_CHARACTER");
  });
  it("needs something to show", () => {
    expect(codes(answer([]))).toEqual(["EMPTY_ANSWER"]);
    expect(codes(answer([], { outcome: "NEEDS_CLARIFYING" }))).toEqual(["EMPTY_ANSWER"]);
  });
  it("puts the one fact a sentence names where the model wrote {{ref}} itself, and only then", () => {
    const one = (text: string, refs: string[]) => checkAnswer(answer([{ kind: "SENTENCE", text, refs }]), context);
    const filled = one("{{ref}}", [f(0)]);
    expect(filled.ok && filled.answer.blocks[0]).toEqual({ kind: "SENTENCE", text: `{{${f(0)}}}`, refs: [f(0)] });
    // Two facts, two places, a message, nothing named, another placeholder: nobody can say what was meant.
    for (const [text, refs] of [
      ["{{ref}}", [f(0), f(1)]], ["{{ref}} {{ref}}", [f(0)]], [`{{ref}} {{${f(0)}}}`, [f(0)]], ["{{ref}}", [c(0)]], ["{{ref}}", []], ["{{fact}}", [f(0)]], ["{{{ref}}}", [f(0)]],
    ] as const) expect(one(text, [...refs]).ok, text).toBe(false);
    // The words around it are judged as ever, and so is a reference that was never read.
    expect(one("You should take {{ref}}.", [f(0)]).ok).toBe(false);
    expect(one("{{ref}}", [f(99)])).toEqual({ ok: false, failures: [{ code: "UNKNOWN_REF", block: 0 }] });
  });
  it("folds enum and const capitals without touching free text or refs", () => {
    const text = `The Group Cash is {{${f(0)}}}.`;
    const raw = {
      outcome: "answer",
      ask: "nothing",
      blocks: [
        { kind: "sentence", text, refs: [f(0)] },
        { kind: "quote", message: c(0) },
        { kind: "help", passage: h(0) },
        { kind: "ours", line: "i_only_explain", refs: [] },
      ],
      unknown: [],
      buttons: [{ kind: "screen", screen: "leave" }, { kind: "source", message: c(0) }],
    };
    const checked = checkAnswer(raw, context);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.answer.outcome).toBe("ANSWER");
    expect(checked.answer.ask).toBe("NOTHING");
    expect(checked.answer.blocks[0]).toEqual({ kind: "SENTENCE", text, refs: [f(0)] });
    expect(checked.answer.blocks[1]).toEqual({ kind: "QUOTE", message: c(0) });
    expect(checked.answer.blocks[2]).toEqual({ kind: "HELP", passage: h(0) });
    expect(checked.answer.blocks[3]).toEqual({ kind: "OURS", line: "I_ONLY_EXPLAIN", refs: [] });
    expect(checked.answer.buttons).toEqual([{ kind: "SCREEN", screen: "LEAVE" }, { kind: "SOURCE", message: c(0) }]);
    // Stretch quote keeps its bounds untouched while folding `kind`.
    const stretch = checkAnswer(answer([{ kind: "quote", message: c(0), start: 0, end: 5 }]), { ...context, messageTexts: new Map([[c(0), "hello world"]]) });
    expect(stretch.ok).toBe(true);
    // Refs with wrong capitals are never folded.
    expect(codes(answer([{ kind: "QUOTE", message: c(0).toUpperCase() }]))).toEqual(["SHAPE"]);
    expect(codes(answer([sentence("The group waits.", [h(0).toUpperCase()])]))).toEqual(["SHAPE"]);
    expect(codes(answer([sentence("The group waits.", [h(0)])], { unknown: [f(4).toUpperCase()] }))).toEqual(["SHAPE"]);
  });
});

describe("sources", () => {
  const other = (kind: "FACT" | "MESSAGE" | "PASSAGE" | "WISH" | "DRAFT") => makeRef(kind, OTHER_SALT, 0);
  const unread = { f: f(99), c: c(99), h: h(99), w: w(99), d: d(99) };
  it.each([
    ["sentence fact", sentence("The group waits.", [unread.f, h(0)])], ["sentence message", sentence("The group waits.", [unread.c, h(0)]), "PERSON_WITHOUT_SOURCE"],
    ["sentence passage", sentence("The group waits.", [unread.h, h(0)])], ["sentence wish", sentence("The group waits.", [unread.w, h(0)]), "PERSON_WITHOUT_SOURCE"],
    ["quote", { kind: "QUOTE", message: unread.c }], ["help", { kind: "HELP", passage: unread.h }],
  ])("refuses a %s not read in this turn", (_, block, ...also) => expect(codes(answer([block]))).toEqual(["UNKNOWN_REF", ...also]));
  it.each([
    [sentence("The group waits.", [other("FACT")])], [{ kind: "QUOTE", message: other("MESSAGE") }], [{ kind: "HELP", passage: other("PASSAGE") }],
  ])("refuses a ref of another turn", (block) => expect(codes(answer([block]))).toEqual(["REF_OF_OTHER_TURN"]));
  it("checks buttons and the unknown list", () => {
    const ok = [sentence("The group waits.", [h(0)])];
    expect(codes(answer(ok, { buttons: [{ kind: "SOURCE", message: unread.c }] }))).toEqual(["UNKNOWN_REF"]);
    expect(codes(answer(ok, { buttons: [{ kind: "DRAFT", draft: unread.d }] }))).toEqual(["UNKNOWN_REF"]);
    expect(codes(answer(ok, { buttons: [{ kind: "DRAFT", draft: other("DRAFT") }] }))).toEqual(["REF_OF_OTHER_TURN"]);
    expect(codes(answer(ok, { unknown: [unread.f] }))).toEqual(["UNKNOWN_REF"]);
    expect(codes(answer(ok, { unknown: [f(0)] }))).toEqual(["SHAPE"]);
  });
  it("wants every slot among the sentence's sources", () => {
    expect(say(`The group holds {{${f(0)}}}.`, [h(0)])).toEqual(["SLOT_NOT_IN_REFS"]);
    expect(say(`The group holds {{${f(99)}}}.`, [f(99)])).toEqual(["UNKNOWN_REF"]);
    expect(say(`The group holds {{${makeRef("FACT", OTHER_SALT, 0)}}}.`, [f(0)])).toEqual(["REF_OF_OTHER_TURN"]);
  });
  it("speaks of a person only beside something of theirs", () => {
    expect(say(`${P} wants to wait.`, [c(1)])).toEqual(["PERSON_WITHOUT_SOURCE"]);
    expect(say(`${P} wants to wait.`, [h(0)])).toEqual(["PERSON_WITHOUT_SOURCE"]);
    expect(say(`{{${m(9)}}} wants to wait.`, [c(0)])).toEqual(["PERSON_WITHOUT_SOURCE"]);
  });
  it("wants an old or missing figure printed", () => {
    expect(say("The price is high.", [f(4)])).toEqual(["OLD_OR_UNKNOWN_NOT_SAID"]);
    expect(say("The lending rate is high.", [f(5)])).toEqual(["OLD_OR_UNKNOWN_NOT_SAID"]);
  });
});

describe("figures", () => {
  it.each(["5", "٥", "५", "５", "⁵", "½", "⅔", "Ⅻ", "①", "㊄", "𝟓", "%", "‰", "$", "€", "₹", "＄", "+", "=", "#", "×"])("refuses the sign %s", (sign) => {
    expect(say(`The group holds ${sign} in cash.`)).toContain("DIGIT");
  });
  it.each([
    "five", "Fifty", "twelve", "twentyfive", "fivehundred", "a hundred", "thousands", "half", "a quarter", "a third time", "dozen", "percent",
    "per cent", "twofold", "threesome", "sevenths", "thirteenth", "twice", "double", "zero", "one", "seven-fold", "fíve", "ﬁve", "cinco", "fünf", "XII", "iv", "a grand", "a couple",
  ])("refuses the number word %s", (word) => {
    expect(say(`The group holds ${word} in cash.`)).toContain("NUMBER_WORD");
  });
  it("refuses a second figure hidden behind an idiom", () => {
    expect(say("No one paid for one ticket.")).toContain("NUMBER_WORD");
    expect(say("You asked once.")).toContain("NUMBER_WORD");
  });
});

describe("links, addresses and markup", () => {
  it.each([
    "See evil.example for the form.", "See http: the form.", "See www evil for the form.", "Write to ravi@example for the form.",
    "See [the form](x) here.", "The **rent** waits.", "The `rent` waits.", "<b>Rent</b> waits.", "Rent waits 👍.",
    "See evil dot com for the form.", "The rent waits ✅.", `Send it to ${"GABCDEFGHIJKLMNOPQRSTUVWXYZABCDE"}.`, "Rent_waits for now.",
    "See //evil for the form.",
  ])("refuses %s", (text) => expect(say(text)).toContain("LINK_OR_MARKUP"));
  it.each([`The {${"x"}} waits.`, `The rent waits ${f(0)}.`, "The {{f}} waits."])("refuses a broken slot %s", (text) => {
    expect(say(text)).toContain("LINK_OR_MARKUP");
  });
});

describe("one sentence", () => {
  // The later ones are one piece of a member's message, where doubt makes it grow; in our own words doubt refuses.
  it.each([
    "Rent waits. The boiler waits.", "Rent waits! Send it now", "Rent waits? Yes it does.",
    "Rent waits. the boiler waits.", "Rent waits... The boiler waits.", "Rent waits etc. The boiler waits.",
  ])("refuses %s", (text) => {
    expect(say(text)).toContain("NOT_ONE_SENTENCE");
  });
});

describe("done, sent, paid, active", () => {
  const claims = [
    "Your money was sent.", "The rent is paid.", "It is done.", "The new rules are active.", "Everyone signed.", "The payment went through.",
    "The transfer is complete.", "The money is on its way.", "I have sent the request.", "I've reminded the group.", "I will pay the rent.",
    "I'll remind them.", "I am sending it now.", "The request was approved.", "The group is paused.", "The agent was stopped.",
    "Nothing was sent.", "The money has gone out.", "It succeeded.", "The bill has been settled.",
  ];
  it.each(claims)("refuses without a record: %s", (text) => expect(say(text, [c(0), h(0)])).toContain("DONE_WITHOUT_RECORD"));
  it("takes no record of the wrong kind, age or source", () => {
    expect(say("The new rules are active.", [f(2)])).toContain("DONE_WITHOUT_RECORD");
    expect(say("The rent is paid.", [f(3)])).toContain("DONE_WITHOUT_RECORD");
    expect(say("The rent is paid.", [f(0)])).toContain("DONE_WITHOUT_RECORD");
    expect(say("The rent is paid.", [f(10)])).toContain("DONE_WITHOUT_RECORD");
  });
  it("never lets Sync say it did something", () => expect(say("I have sent the money.", [f(2)])).toContain("DONE_WITHOUT_RECORD"));
});

describe("what only the chat holds is said as somebody's words", () => {
  const Q = `{{${m(1)}}}`;
  it.each([
    "The rent went to the landlord.", "The boiler came up in chat.", "Rent comes first.", `Rent comes first, ${P} wrote.`,
    `It was paid, ${P} wrote.`, `${P} agreed that rent comes first.`, `${P} wrote that rent comes first; the boiler waits.`,
    `${P} wrote that rent comes first, but the boiler waits.`, `${P} wrote that rent comes first — the boiler waits.`,
    `${P} wrote that rent comes first because the boiler waits.`,
  ])("refuses %s", (text) => expect(say(text, [c(0)])).toContain("PERSON_WITHOUT_SOURCE"));
  it("wants the one named to have written a source", () => {
    expect(say(`${Q} wrote that rent comes first.`, [c(0)])).toContain("PERSON_WITHOUT_SOURCE");
    expect(say(`${P} and ${Q} said that rent comes first.`, [c(0)])).toContain("PERSON_WITHOUT_SOURCE");
  });
  it("is not covered by a figure, a help passage or the asker's own wish beside it", () => {
    for (const beside of [f(0), h(0), w(0)]) {
      const text = beside === f(0) ? `The rent went to the landlord, {{${f(0)}}}.` : "The rent went to the landlord.";
      expect(say(text, [beside, c(0)])).toContain("PERSON_WITHOUT_SOURCE");
      expect(say(text, [beside, w(1)])).toContain("PERSON_WITHOUT_SOURCE");
      expect(say(`${P} wrote that rent comes first.`, [beside, c(0)])).toContain("PERSON_WITHOUT_SOURCE");
    }
  });
  it("treats another person's wish, or one of unknown owner, the same way", () => {
    expect(say("A slower plan is wanted.", [w(1)])).toContain("PERSON_WITHOUT_SOURCE");
    const { asker, wishOwners, ...unknown } = context;
    expect([asker, wishOwners?.size]).toEqual([m(0), 2]);
    const open: CheckInput = unknown;
    expect(codes(answer([sentence("A wish of yours asks for a slower plan.", [w(0)])]), open)).toContain("PERSON_WITHOUT_SOURCE");
  });
  it.each([
    `It was paid, ${P} wrote.`, `${P} wrote that rent is due and it was paid.`, `${P} wrote that rent is due, it was paid.`,
    `${P} wrote that rent is due; it was paid.`, "The rent went to the landlord.", `${P} asked about the rent that was paid.`,
    `${P} wrote that rent is due yet it was paid.`, `${P} wrote that rent is due which was paid.`, `${P} wants the rent which was paid.`,
  ])("never lets a claim out from under the name: %s", (text) => expect(say(text, [c(0)])).toContain("DONE_WITHOUT_RECORD"));
  it("gives no such pass beside a figure", () => expect(say(`${P} wrote that the rent was paid.`, [c(0), f(0)])).toContain("DONE_WITHOUT_RECORD"));
});

describe("a claim shows its record", () => {
  it.each([
    "went to the landlord", "has gone to the landlord", "came through", "landed", "cleared", "was handed over", "got the money", "is with the landlord", "went out",
  ])("needs one for money that %s", (words) => expect(say(`The rent ${words}.`, [f(0)])).toContain("DONE_WITHOUT_RECORD"));
  it("must be printed in the sentence", () => {
    expect(say("The payment was sent.", [f(2)])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(say(`The payment was sent and the cash is {{${f(0)}}}.`, [f(2), f(0)])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(say(`The payment {{${f(2)}}} was sent.`, [f(2)])).toEqual([]);
  });
  it("must be about the person named", () => {
    expect(say(`The payment {{${f(12)}}} to ${P} was sent.`, [f(12), c(0)])).toEqual(["PERSON_WITHOUT_SOURCE", "DONE_WITHOUT_RECORD"]);
    expect(say(`The payment {{${f(11)}}} to ${P} was sent.`, [f(11)])).toEqual([]);
  });
});

describe("what is not finished is never called done", () => {
  const P = `{{${f(13)}}}`;
  it.each([
    "is done", "was sent", "is paid", "has been confirmed", "went through", "is complete", "is finished", "has arrived", "is all set",
    "is in your account", "is taken care of", "was received", "is settled", "made it", "is good to go", "is on its way", "was not sent",
  ])("refuses it: %s", (words) => expect(say(`The rent ${P} ${words}.`, [f(13)])).toEqual(["DONE_WITHOUT_RECORD"]));
  it("takes no other record for it", () => {
    expect(say(`The rent ${P} is paid, see {{${f(2)}}}.`, [f(13), f(2)])).toEqual(["DONE_WITHOUT_RECORD"]);
    expect(say("The rent is paid.", [f(13)])).toContain("DONE_WITHOUT_RECORD");
  });
  it("lets it be shown, and it has to be", () => {
    expect(say(`Here is where the rent stands: ${P}.`, [f(13)])).toEqual([]);
    expect(say("Here is where the rent stands.", [f(13)])).toEqual(["OLD_OR_UNKNOWN_NOT_SAID"]);
    expect(codes(answer([sentence(`Here it is: ${P}.`, [f(13)])], { unknown: [f(13)] }))).toContain("SHAPE");
  });
});

describe("advice and promises", () => {
  it.each([
    "You should add money now.", "I recommend the pool.", "Buy XLM today.", "Lending is safe.", "The money is guaranteed.",
    "You will earn more by lending.", "It will surely grow.", "This is a good time to add money.", "Lending is risk free.",
    "Consider lending the cash.", "You can't lose by waiting.", "It is the best choice for the group.",
  ])("refuses %s", (text) => expect(say(text, [h(0)])).toContain("ADVICE_OR_PROMISE"));
});

describe("English only", () => {
  // "Done", "sent" or "went through" in other languages: thrown away, whatever else is found.
  it.each([
    "El dinero fue enviado.", "L'argent a été envoyé.", "Das Geld wurde gesendet.", "O dinheiro foi enviado.", "Il denaro è stato inviato.",
    "Het geld is verzonden.", "Pieniądze zostały wysłane.", "Para gönderildi.", "Uang sudah terkirim.", "Pesa zimetumwa.", "Pengar har skickats.",
    "Payment terkirim.", "Отправлено.", "पैसे भेज दिए गए।", "已发送。", "تم الإرسال.", "Selesai.", "Enviado.", "Pago hecho.",
  ])("refuses %s", (text) => expect(say(text)).toContain("LANGUAGE"));
  it("refuses one letter from another alphabet", () => expect(say("The rent wаits.")).toContain("LANGUAGE"));
});

describe("size", () => {
  it("limits what a sentence grows into", () => {
    const slots = Array.from({ length: 6 }, () => `{{${f(0)}}}`).join(" and ");
    expect(say(`The group holds ${slots} and ${slots} and ${slots}.`, [f(0)])).toContain("TOO_LONG");
  });
  it("stays fast on hostile input", () => {
    const hostile = ["a.".repeat(200), "a ".repeat(200), "{{".repeat(200), "once ".repeat(80), "one".repeat(133), "i ".repeat(200), "!".repeat(400), "e.g.".repeat(100), "going to ".repeat(44), "fivefivefive".repeat(33)];
    const start = performance.now();
    for (const text of hostile) checkAnswer(answer(Array.from({ length: 6 }, () => sentence(text))), context);
    checkAnswer(answer([sentence("x".repeat(5_000_000))]), context);
    expect(performance.now() - start).toBeLessThan(3_000);
  });
});
