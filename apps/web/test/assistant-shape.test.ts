/** LOCAL_UNIT. The page keeps its own copy of the shown answer. This fails when the copy and the server's differ. */
import { describe, expect, it } from "vitest";
import { SCREENS, REASONS, REASON_CODES, shownAnswerSchema as theirs, mentions } from "../../../packages/assistant/src/shapes/index.ts";
import { FACT_STATES, PENDING_WORDS, SOURCES } from "../../../packages/assistant/src/shapes/facts.ts";
import { DISTRESS_ANSWER } from "../../../packages/assistant/src/words/distress.ts";
import { CANNOT_ANSWER, DISTRESS_TITLE, FACT_STATES as OUR_STATES, mentionsSync, PENDING_ENDINGS, PENDING_LABELS, pendingOf, readAnswer, REASON_CODES as OURS, SCREENS as OUR_SCREENS, shownAnswerSchema as ours, SOURCE_WORDS } from "../src/lib/assistant.ts";
import { READY_SENTENCES } from "../src/views/assistant/words.ts";
import { BLOCKS, GOOD, answer } from "./assistant-fixtures.ts";

const bad: [string, unknown][] = [
  ["an unknown block", answer({ blocks: [{ kind: "CHART", title: "x" }] })],
  ["an unknown field", { ...answer(), html: "<b>x</b>" }],
  ["an unknown field in a block", answer({ blocks: [{ ...BLOCKS.quote, url: "https://example.invalid" }] })],
  ["a link button", answer({ buttons: [{ kind: "LINK", href: "https://example.invalid" }] })],
  ["a screen the server has not", answer({ buttons: [{ kind: "SCREEN", screen: "ELSEWHERE" }] })],
  ["a sentence without a source", answer({ blocks: [{ ...BLOCKS.sentence, sources: [] }] })],
  ["a hidden character", answer({ blocks: [{ ...BLOCKS.quote, name: "Me\u202ei" }] })],
  ["too many blocks", answer({ blocks: Array.from({ length: 7 }, () => BLOCKS.quote) })],
  ["a reason nobody knows", answer({ reason: "SOMETHING" })],
  ["a bad ref", answer({ blocks: [{ kind: "SENTENCE", parts: [{ kind: "FACT", fact: "f_1", printed: "1" }], sources: [{ kind: "HELP", title: "t" }] }] })],
  ["a draft with a value nobody may set", answer({ buttons: [{ kind: "DRAFT", draft: { ref: "d_bcdfghjk_b", endsAt: "2026-12-25T10:00:00.000Z", fields: { kind: "PAYMENT", address: "G" } } }] })],
  ["an amount without a coin", answer({ buttons: [{ kind: "DRAFT", draft: { ref: "d_bcdfghjk_b", endsAt: "2026-12-25T10:00:00.000Z", fields: { kind: "DEPOSIT", coin: null, amount: { value: "10", origin: { from: "ASKER", span: { start: 0, end: 2 } } } } } }] })],
  ["a half-filled structured fact source", answer({ blocks: [{ kind: "SENTENCE", parts: [{ kind: "FACT", fact: "f_bcdfghjk_b", printed: "1" }], sources: [{ kind: "FACT", printed: "1", value: "1" }] }] })],
  ["an unfinished structured fact without pending", answer({ blocks: [{ kind: "SENTENCE", parts: [{ kind: "FACT", fact: "f_bcdfghjk_b", printed: "1" }], sources: [{ kind: "FACT", printed: "1", value: "1", what: "payment", source: "ledger", at: "2026-12-25T10:00:00.000Z", state: "UNFINISHED" }] }] })],
  ["an ok structured fact with pending", answer({ blocks: [{ kind: "SENTENCE", parts: [{ kind: "FACT", fact: "f_bcdfghjk_b", printed: "1" }], sources: [{ kind: "FACT", printed: "1", value: "1", what: "payment", source: "ledger", at: "2026-12-25T10:00:00.000Z", state: "OK", pending: "OPEN" }] }] })],
  ["a structured fact with unknown source", answer({ blocks: [{ kind: "SENTENCE", parts: [{ kind: "FACT", fact: "f_bcdfghjk_b", printed: "1" }], sources: [{ kind: "FACT", printed: "1", value: "1", what: "cash", source: "someone", at: "2026-12-25T10:00:00.000Z", state: "OK" }] }] })],
];

describe("the page's copy of the shown answer", () => {
  it.each(Object.entries(GOOD))("reads %s as the server's schema does", (_name, value) => {
    expect(theirs.safeParse(value).success).toBe(true);
    expect(ours.parse(value)).toEqual(theirs.parse(value));
  });
  it.each(bad)("refuses %s as the server's schema does", (_name, value) => {
    expect(theirs.safeParse(value).success).toBe(false);
    expect(ours.safeParse(value).success).toBe(false);
    expect(readAnswer(value)).toBeNull();
  });
  it("knows the same blocks, reasons, screens, sources and sentences", () => {
    const kinds = (schema: typeof ours | typeof theirs) =>
      (schema.shape.blocks as unknown as { element: { options: { shape: { kind: { value: string } } }[] } }).element.options.map((o) => o.shape.kind.value).sort();
    expect(kinds(ours)).toEqual(kinds(theirs));
    expect([...OURS]).toEqual([...REASON_CODES]);
    expect([...OUR_SCREENS]).toEqual([...SCREENS]);
    expect([...SOURCE_WORDS]).toEqual(Object.values(SOURCES));
    for (const [code, sentence] of Object.entries(READY_SENTENCES)) expect(sentence).toBe(REASONS[code as keyof typeof REASONS]);
    expect(CANNOT_ANSWER).toBe(REASONS.ANSWER_REFUSED);
  });
  it("knows the app's own words for distress, which decide that nothing is shown beside them", () => {
    expect(DISTRESS_TITLE).toBe(DISTRESS_ANSWER[0]);
  });
  it("knows every way the server says a figure is not finished", () => {
    expect([...OUR_STATES]).toEqual([...FACT_STATES]);
    expect(PENDING_LABELS).toEqual(PENDING_WORDS);
    expect([...PENDING_ENDINGS]).toEqual(Object.values(PENDING_WORDS));
    for (const ending of PENDING_ENDINGS) expect(pendingOf(`40 USDC · payment · Sync records 16:40 · ${ending}`)).toBe(ending);
    expect(pendingOf("40 USDC · group cash · ledger 16:40")).toBeNull();
  });
  it("hears a call for Sync where the server does", () => {
    for (const text of ["@Sync hello", "hi @sync, what?", "@SYNC.", "mail@sync.example", "@syncer", "@@sync", "a_@sync", "@sync-team", "sync", "(@sync)", "＠sync"]) {
      expect([text, mentionsSync(text)]).toEqual([text, mentions(text).some((m) => m.username === "sync")]);
    }
  });
});
