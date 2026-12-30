import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  answerSchema, answerSchemaFor, catchUpAnswerSchema, FACT_RUNGS, LEVELS, levelOf, parseShape, REASONS, REASON_CODES, shownAnswerSchema, VOICE_RUNGS,
} from "../../src/shapes/index.ts";
import { c, d, f, h, NOW } from "./kit.ts";

const sentence = { kind: "SENTENCE", text: `The group holds {{${f()}}}.`, refs: [f()] };
const answer = { outcome: "ANSWER", ask: "NOTHING", blocks: [sentence, { kind: "QUOTE", message: c() }, { kind: "HELP", passage: h() }], unknown: [], buttons: [] as unknown[] };
const ok = (v: unknown) => parseShape(answerSchema, v).ok;

describe("the answer", () => {
  it("is sentences with sources, quotes and help by reference", () => {
    expect(ok(answer)).toBe(true);
    expect(ok({ ...answer, buttons: [{ kind: "DRAFT", draft: d() }, { kind: "SCREEN", screen: "LEAVE" }, { kind: "SOURCE", message: c() }] })).toBe(true);
  });
  it.each([
    ["a sentence without a source", { ...sentence, refs: [] }], ["a source that is not a ref", { ...sentence, refs: ["ledger"] }],
    ["an opinion", { kind: "OPINION", text: "You should.", refs: [f()] }], ["a quote with its own words", { kind: "QUOTE", message: c(), text: "x" }],
    ["help retold", { kind: "HELP", passage: h(), text: "x" }], ["hidden characters", { ...sentence, text: "a​b" }],
    ["a line break", { ...sentence, text: "a\nb" }], ["too long", { ...sentence, text: "x".repeat(401) }], ["empty", { ...sentence, text: "" }],
  ])("refuses %s", (_name, block) => expect(ok({ ...answer, blocks: [block] })).toBe(false));
  it("refuses extra fields, free unknown text and a link button", () => {
    for (const v of [
      { ...answer, note: "x" }, { ...answer, unknown: ["the price is probably 3"] }, { ...answer, blocks: Array(7).fill(sentence) },
      { ...answer, buttons: [{ kind: "SCREEN", screen: "https://x.example" }] }, { ...answer, buttons: [{ kind: "SCREEN", screen: "SEND", url: "x" }] },
      { ...answer, ask: "Which Ravi?" }, { ...answer, outcome: "DONE" },
    ]) expect(ok(v)).toBe(false);
  });
  it("gives a catch-up no draft and no screen", () => {
    expect(parseShape(catchUpAnswerSchema, { ...answer, buttons: [{ kind: "SOURCE", message: c() }] }).ok).toBe(true);
    for (const button of [{ kind: "DRAFT", draft: d() }, { kind: "SCREEN", screen: "SEND" }]) {
      expect(parseShape(answerSchemaFor("CATCH_UP"), { ...answer, buttons: [button] }).ok).toBe(false);
    }
  });
  it("never throws on anything", () => fc.assert(fc.property(fc.anything(), (x) => { parseShape(answerSchema, x); })));
  it("has a shown form that carries printed values", () => {
    const shown = {
      outcome: "ANSWER", ask: "NOTHING", reason: null, unknown: [], buttons: [], searched: [], catchUp: { from: NOW, to: NOW, read: 3, mayNotRead: 2, mostUnread: false },
      blocks: [{ kind: "SENTENCE", parts: [{ kind: "TEXT", text: "Cash is " }, { kind: "FACT", fact: f(), printed: "412.50 USDC · group cash · ledger 12:04" }], sources: [{ kind: "HELP", title: "t" }] }],
    };
    expect(parseShape(shownAnswerSchema, shown).ok).toBe(true);
    expect(parseShape(shownAnswerSchema, { ...shown, html: "<a>" }).ok).toBe(false);
  });
});

describe("reasons and levels", () => {
  it("has one plain sentence for every code", () => {
    for (const code of REASON_CODES) {
      const words = REASONS[code];
      expect(words.length, code).toBeLessThanOrEqual(200);
      expect(words, code).toMatch(/^[A-Z].*\.$/s);
      expect(words, code).not.toMatch(/[_{}]/);
    }
    // Whose limit was met is never said: it could show that somebody else asked in private.
    const limits = ["BUDGET_PERSON", "BUDGET_GROUP", "BUDGET_ALL", "BUDGET_NEW_ACCOUNTS"] as const;
    expect([...new Set(limits.map((code) => REASONS[code]))]).toEqual(["Today's limit is reached. Everything else works."]);
    expect(new Set(Object.values(REASONS)).size).toBeGreaterThan(REASON_CODES.length - 3 - (limits.length - 1));
  });
  it("names the more limiting level", () => {
    expect(levelOf("ALL_FRESH", "FULL")).toBe(1);
    expect(levelOf("SOMETHING_MISSING", "FULL")).toBe(2);
    expect(levelOf("SAVED_FIGURES", "FULL")).toBe(3);
    expect(levelOf("SAVED_FIGURES", "SHORT")).toBe(4);
    expect(levelOf("ALL_FRESH", "FIXED")).toBe(5);
    expect(levelOf("WORDS_ONLY", "SHORT")).toBe(6);
    expect(levelOf("WORDS_ONLY", "OFF")).toBe(7);
    for (const facts of FACT_RUNGS) for (const voice of VOICE_RUNGS) expect(LEVELS[levelOf(facts, voice)]).toBeDefined();
  });
});
