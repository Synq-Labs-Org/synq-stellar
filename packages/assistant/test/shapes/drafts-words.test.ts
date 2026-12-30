import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  amountInWords, amountOfQuestion, coinInWords, draftInputSchema, draftViewSchema, locate, mayFillDraft, mentions, parseShape, personOfQuestion,
  sentences, understandingSchema, wishWords, type Fact,
} from "../../src/shapes/index.ts";
import { c, cash, d, f, NOW } from "./kit.ts";

describe("pointing at the asker's words", () => {
  it("finds words only whole and only once", () => {
    expect(locate("pay @ravi 20 USDC", "20")).toEqual({ start: 10, end: 12 });
    for (const [text, words] of [
      ["pay 120", "20"], ["pay 20.5", "20"], ["pay 1,000", "000"], ["pay 1 000", "000"], ["pay 1 000", "1"], ["pay -20", "20"], ["pay 20k", "20"],
      ["pay 20 or 20", "20"], ["pay twenty", "20"], ["pay 20", ""], ["pay 20", " 20"], ["@anna", "@ann"],
    ] as const) expect(locate(text, words), `${text} / ${words}`).toBeNull();
  });
  it("reads an amount as written", () => {
    expect(amountOfQuestion("pay 12.5 USDC", "12.5")?.value).toBe("125000000");
    expect(amountOfQuestion("send 20.", "20")?.value).toBe("200000000");
    for (const words of ["0", "-1", "1,5", "1e3", "NaN", "ten", "०", "１", "1.00000001", "9".repeat(60)]) expect(amountInWords(words), words).toBeNull();
  });
  it("takes a person only as one exact @username in the question", () => {
    expect(personOfQuestion("@sync pay @ravi 20")?.value).toBe("ravi");
    expect(personOfQuestion("pay @Ravi 20, thanks @ravi")?.value).toBe("ravi");
    expect(personOfQuestion("@sync pay @ravi, thanks @ravi.")?.value).toBe("ravi");
    for (const text of ["pay Ravi 20", "pay @ravi and @mei", "mail a@ravi.com", "pay @ravi-b", "pay @ravi.b", "pay @rаvi", "pay @ravі", "pay @ravi\u200bx", "pay @ravi\u0301", "pay @\u212Aim", "pay @ｒavi", "pay @@ravi", "pay @ab"]) {
      expect(personOfQuestion(text), text).toBeNull();
    }
  });
  it("never returns a span that is not the words", () => {
    fc.assert(fc.property(fc.string({ unit: "grapheme" }), fc.string({ unit: "grapheme" }), (text, words) => {
      const span = locate(text, words);
      expect(span === null || text.slice(span.start, span.end) === words).toBe(true);
      for (const x of mentions(text)) expect(text.slice(x.span.start, x.span.end).toLowerCase()).toBe(`@${x.username}`);
    }), { numRuns: 500 });
  });
  it("splits whole sentences", () => {
    const text = "I don't want to avoid borrowing. Keep 1.5 aside!\nOk";
    expect(sentences(text).map((s) => text.slice(s.start, s.end))).toEqual(["I don't want to avoid borrowing.", "Keep 1.5 aside!", "Ok"]);
    fc.assert(fc.property(fc.string({ unit: "grapheme" }), (t) => {
      let last = 0;
      for (const s of sentences(t)) { expect(s.start).toBeGreaterThanOrEqual(last); expect(t.slice(s.start, s.end).trim()).toBe(t.slice(s.start, s.end)); last = s.end; }
    }), { numRuns: 500 });
  });
});

describe("where a sentence ends", () => {
  const pieces = (text: string) => sentences(text).map((s) => text.slice(s.start, s.end));
  it.each([
    "We will not borrow. Keep cash.", "We will not borrow?\nKeep cash.", "We will not borrow!  “Keep cash.”", "Pay now! 😄 Keep cash.",
    "¿No pedimos prestado? ¡Guarda el efectivo!", "Wir leihen nichts. Das Geld bleibt.",
    "हम उधार नहीं लेंगे। पैसे बचाओ।", "हम उधार नहीं लेंगे॥ पैसे बचाओ।", "கடன் வாங்க மாட்டோம். பணத்தை வையுங்கள்.", "لن نقترض؟ احتفظ بالمال.", "我们不借钱。 留着现金。",
  ])("splits %j into two", (text) => expect(pieces(text)).toHaveLength(2));
  it.each([
    // No mark, or only a line break.
    "never lend the deposit", "We never agreed that we would\nlend the deposit.", "Never agree to this\nLend the deposit",
    // Ellipsis in every form.
    "Never... Lend the deposit.", "Never… Lend the deposit.", "Never. . . Lend the deposit.", "Never . Lend the deposit.", "Never…. Lend the deposit.", "Never?.. Lend the deposit.",
    // Abbreviations.
    "Not without asking, e.g. Ravi.", "Never pay Mr. Sharma.", "Never pay Smt. Sharma.", "Never pay J. K. Rao.", "Never more than Rs. Five hundred.", "Never sell anything, ggf. Gold.",
    "Ich will nicht alles verkaufen, z. B. Gold.", "No quiero pagar, p. ej. Alquiler.", "No quiero pagar al Sra. García.", "मैं डॉ. शर्मा को पैसे नहीं दूँगा", "நான் திரு. ரவிக்கு பணம் தர மாட்டேன்", "لا أدفع إلى د. سامي.",
    // What follows goes on: lower case, a number, or nothing that is a word.
    "Never. lend the deposit.", "Never sell! (not even) a little.", "Never more than ca. 500.", "Pay at most. 500 is too much.", "Do not lend. 😄",
    // A number before the dot: an ordinal or a list.
    "Ich zahle nicht vor dem 3. Mai.", "Never do this: 1. Sell the gold",
    // No space after the mark.
    "Never.Lend", "我们从不。借钱",
  ])("keeps %j whole", (text) => expect(pieces(text)).toEqual([text.trim()]));
  it("lets a wish take no less than a whole piece", () => {
    const text = "हम ऐसा कभी नहीं करेंगे...\nउधार देंगे।";
    expect(wishWords(text, { kind: "SENTENCES", first: 0, last: 0 })?.words).toBe(text);
    expect(wishWords(text, { kind: "SENTENCES", first: 1, last: 1 })).toBeNull();
  });
});

describe("wishes", () => {
  const pointer = { message: c(), topic: "THINGS_TO_AVOID", part: { kind: "SENTENCES", first: 0, last: 0 } };
  it("is a pointer and a topic, never text", () => {
    expect(parseShape(understandingSchema, { wishes: [pointer, { ...pointer, part: { kind: "WHOLE_MESSAGE" } }] }).ok).toBe(true);
    for (const bad of [
      { ...pointer, text: "avoid borrowing" }, { ...pointer, topic: "MONEY" }, { ...pointer, message: "this turn" },
      { ...pointer, part: { kind: "SENTENCES", first: -1, last: 0 } }, { ...pointer, part: { kind: "WORDS", words: "x" } },
    ]) expect(parseShape(understandingSchema, { wishes: [bad] }).ok).toBe(false);
    expect(parseShape(understandingSchema, { wishes: Array(6).fill(pointer) }).ok).toBe(false);
  });
  it("gives only whole sentences", () => {
    const text = "No loans. Keep cash.";
    expect(wishWords(text, { kind: "SENTENCES", first: 1, last: 1 })?.words).toBe("Keep cash.");
    expect(wishWords(text, { kind: "WHOLE_MESSAGE" })?.words).toBe(text);
    for (const part of [{ kind: "SENTENCES", first: 1, last: 0 }, { kind: "SENTENCES", first: 0, last: 9 }] as const) expect(wishWords(text, part)).toBeNull();
  });
});

describe("drafts", () => {
  it("takes the kind of thing asked for and nothing else", () => {
    for (const kind of ["RULES", "PAYMENT", "REQUEST", "DEPOSIT", "SWAP"]) expect(parseShape(draftInputSchema, { kind }).ok, kind).toBe(true);
    for (const draft of [
      { kind: "PAYMENT", amount: "20" }, { kind: "PAYMENT", coin: "USDC" }, { kind: "PAYMENT", person: "lea" }, { kind: "RULES", message: c() },
      { kind: "RULES", words: "keep half" }, { kind: "INVOICE" }, {}, { draft: { kind: "PAYMENT" } },
    ]) expect(parseShape(draftInputSchema, draft).ok, JSON.stringify(draft)).toBe(false);
  });
  it("lets only the asker's own ledger figures fill a form", () => {
    const own: Fact = { ...cash, label: "YOUR_BALANCE" };
    expect(mayFillDraft(own)).toBe(true);
    for (const fact of [
      { ...cash, label: "REQUEST_AMOUNT" }, { ...cash, label: "INVOICE_AMOUNT" }, { ...cash, label: "DEPOSIT" }, cash,
      { ...own, source: "RECORDS" }, { ...own, state: "STALE" },
    ] as Fact[]) expect(mayFillDraft(fact), `${fact.label} ${fact.source} ${fact.state}`).toBe(false);
  });
  it("shows where every filled field came from", () => {
    const origin = { from: "ASKER", span: { start: 0, end: 2 } };
    const view = { ref: d(), endsAt: NOW, fields: { kind: "PAYMENT", to: null, coin: { value: "USDC", origin }, amount: { value: "1", origin }, note: null } };
    expect(parseShape(draftViewSchema, view).ok).toBe(true);
    for (const fields of [
      { ...view.fields, amount: { value: "1" } }, { ...view.fields, amount: { value: 1, origin } }, { ...view.fields, amount: { value: "0", origin } },
      { ...view.fields, to: { value: "ravi", origin: { from: "LEDGER", fact: f(), ledger: 1, readAt: NOW } } },
      { ...view.fields, amount: { value: "1", origin: { from: "MESSAGE", message: c(), span: origin.span } } },
      { ...view.fields, coin: null },
    ]) expect(parseShape(draftViewSchema, { ...view, fields }).ok).toBe(false);
    expect(parseShape(draftViewSchema, { ...view, fields: { kind: "SWAP", sell: null, amount: { value: "1", origin } } }).ok).toBe(false);
    expect([coinInWords("usdc"), coinInWords("XLM"), coinInWords("dollars"), coinInWords("$"), coinInWords("ХLM")]).toEqual(["USDC", "XLM", null, null, null]);
  });
});
