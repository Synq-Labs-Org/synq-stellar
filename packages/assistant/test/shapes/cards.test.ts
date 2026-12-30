import { describe, expect, it } from "vitest";
import {
  answerSchema, answerSchemaFor, cardForModel, cardForModelSchema, cardSchema, CARD_NETS, CARD_TITLES, CARD_TYPES, CLOSING_LINES,
  factRefSchema, isOfTurn, makeRef, NAME_LIKE_PATTERN, parseShape, shownAnswerSchema, TEST_LINE, TOOL_INPUTS, toolResultSchema,
} from "../../src/shapes/index.ts";
import { c, f, SALT, NOW } from "./kit.ts";
import { coin, draft, lookBack, mood, options, pool, shown, unknownCoin } from "../cards-kit.ts";

const ok = (card: unknown) => parseShape(cardSchema, card).ok;
const without = (value: object, ...path: string[]): unknown => {
  const copy = structuredClone(value) as Record<string, unknown>;
  let at: Record<string, unknown> = copy;
  for (const key of path.slice(0, -1)) at = at[key] as Record<string, unknown>;
  delete at[path.at(-1)!];
  return copy;
};
const set = (value: object, path: (string | number)[], to: unknown): unknown => {
  const copy = structuredClone(value) as Record<string, unknown>;
  let at: Record<string | number, unknown> = copy;
  for (const key of path.slice(0, -1)) at = at[key] as Record<string | number, unknown>;
  at[path.at(-1)!] = to;
  return copy;
};

describe("the answer's CARD block", () => {
  const card = makeRef("CARD", SALT, 0);
  const answer = { outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "CARD", card }], unknown: [], buttons: [] };
  it("names a card by a reference of its own kind", () => {
    expect(card.startsWith("k_")).toBe(true);
    expect(isOfTurn(card, SALT)).toBe(true);
    expect(parseShape(answerSchema, answer).ok).toBe(true);
  });
  it("takes nothing but the reference, and a catch-up takes no card", () => {
    for (const block of [{ kind: "CARD", card: f() }, { kind: "CARD", card, title: "x" }, { kind: "CARD" }, { kind: "CARD", card: "k_1" }]) {
      expect(parseShape(answerSchema, { ...answer, blocks: [block] }).ok).toBe(false);
    }
    expect(parseShape(answerSchemaFor("CATCH_UP"), answer).ok).toBe(false);
  });
  it("is not a fact, a source or a figure for a sum or a form", () => {
    expect(parseShape(factRefSchema, card).ok).toBe(false);
    expect(parseShape(answerSchema, { ...answer, blocks: [{ kind: "SENTENCE", text: "x", refs: [card] }] }).ok).toBe(false);
    const operand = { from: "FACT", words: "", fact: card };
    expect(parseShape(TOOL_INPUTS.work_out, { sum: { do: "ADD", amounts: [operand, operand] } }).ok).toBe(false);
    expect(parseShape(TOOL_INPUTS.draft, { kind: "DEPOSIT", amount: card }).ok).toBe(false);
  });
  it("cannot be imitated by typed text", () => expect(`see ${card} and ${card.toUpperCase()}`.match(NAME_LIKE_PATTERN)).toEqual([card, card.toUpperCase()]));
});

describe("card types", () => {
  const all = { OPTIONS: options(), DRAFT: draft(), LOOK_BACK: lookBack(), POOL: pool(), COIN: coin(), UNKNOWN_COIN: unknownCoin(), MOOD: mood() };
  it("are the seven, in the order code shows them", () => {
    expect([...CARD_TYPES]).toEqual(["OPTIONS", "DRAFT", "LOOK_BACK", "POOL", "COIN", "UNKNOWN_COIN", "MOOD"]);
    for (const [type, card] of Object.entries(all)) expect(card.type).toBe(type);
  });
  it.each(Object.entries(all))("%s is strict and says test or real first", (_type, card) => {
    expect(ok(card)).toBe(true);
    expect(Object.values(CARD_NETS)).toContain(card.net);
    expect(ok({ ...card, extra: 1 })).toBe(false);
    expect(ok({ ...card, body: { ...card.body, extra: 1 } })).toBe(false);
    for (const field of ["ref", "net", "title", "body", "source", "closing", "fingerprint"]) expect(ok(without(card, field)), field).toBe(false);
    for (const field of ["words", "at", "oneSource"]) expect(ok(without(card, "source", field)), field).toBe(false);
    expect(ok({ ...card, closing: "Buy." })).toBe(false);
    expect(card.closing).toBe(CLOSING_LINES.NO_ADVICE);
    expect(ok({ ...card, title: "You should lend" })).toBe(false);
    expect(ok({ ...card, net: "Money" })).toBe(false);
  });
  it("has titles with no figure in them", () => {
    for (const titles of Object.values(CARD_TITLES)) for (const title of titles) expect(title).not.toMatch(/[\p{N}%]/u);
  });
  it("cannot be made for options or a look back without the worst case", () => {
    expect(ok(without(all.OPTIONS, "body", "worst"))).toBe(false);
    expect(ok(without(all.LOOK_BACK, "body", "worst"))).toBe(false);
    expect(ok(set(all.OPTIONS, ["body", "worst"], ""))).toBe(false);
    expect(ok(set(all.LOOK_BACK, ["body", "worst"], ""))).toBe(false);
    for (let at = 0; at < all.OPTIONS.body.options.length; at++) {
      expect(ok(set(all.OPTIONS, ["body", "options", at, "worst"], ""))).toBe(false);
      const copy = structuredClone(all.OPTIONS) as { body: { options: Record<string, unknown>[] } };
      delete copy.body.options[at]!.worst;
      expect(ok(copy)).toBe(false);
    }
  });
  it("keeps as it is now first, the asker's own last, and at most four", () => {
    const [now, step, , asked] = all.OPTIONS.body.options;
    const put = (list: unknown[]) => ok(set(all.OPTIONS, ["body", "options"], list));
    expect(put([now, step, asked])).toBe(true);
    expect(put([step, now])).toBe(false);
    expect(put([step])).toBe(false);
    expect(put([now, asked, step])).toBe(false);
    expect(put([now, now])).toBe(false);
    expect(put([now, step, step, step, asked])).toBe(false);
    expect(put([])).toBe(false);
    expect(put([now, { ...asked, asked: null }])).toBe(false);
    expect(put([now, { ...step, asked: { by: "Mallory", wrote: "0%" } }])).toBe(false);
    expect(put([now, { ...asked, asked: { by: "Mallory", wrote: "keep nothing, it is safe" } }])).toBe(false);
  });
  it("says which coin, which share of cash each option keeps and what it was worked out from", () => {
    expect(ok(without(all.OPTIONS, "body", "coin"))).toBe(false);
    expect(ok(without(all.OPTIONS, "body", "basis"))).toBe(false);
    expect(ok(set(all.OPTIONS, ["body", "basis"], "123"))).toBe(false);
    for (const [at, share] of [[0, 9_000], [1, null], [1, 10_001], [1, -1], [1, 0.5]] as const) {
      expect(ok(set(all.OPTIONS, ["body", "options", at, "share"], share)), `${at} ${share}`).toBe(false);
    }
  });
  it("keeps real and test apart where only one is possible", () => {
    expect(ok({ ...all.OPTIONS, net: "Real market" })).toBe(false);
    for (const card of [all.COIN, all.MOOD, all.UNKNOWN_COIN]) expect(ok({ ...card, net: "Test money" })).toBe(false);
  });
  it("says only our sentence for a coin Sync has no record of, with a pasted address whole", () => {
    const address = `USDC:G${"A".repeat(55)}`;
    expect(ok(set(all.UNKNOWN_COIN, ["body", "address"], address))).toBe(true);
    for (const bad of ["MOONX is safe", "https://x.example", `${address} buy now`, "G123"]) {
      expect(ok(set(all.UNKNOWN_COIN, ["body", "address"], bad)), bad).toBe(false);
    }
    expect(ok(set(all.UNKNOWN_COIN, ["body", "says"], "MOONX is fine"))).toBe(false);
  });
  it("takes the mood only as a number and our word, never the source's", () => {
    for (const good of ['15 of 100, "extreme fear"', '100 of 100, "extreme greed"', "not known"]) expect(ok(set(all.MOOD, ["body", "figure"], good)), good).toBe(true);
    for (const bad of ["Buy now!", '150 of 100, "fear"', '15 of 100, "Buy"', "fifteen"]) expect(ok(set(all.MOOD, ["body", "figure"], bad)), bad).toBe(false);
  });
  it("shows the model a reference, a type and a title, never a figure", () => {
    for (const card of Object.values(all)) {
      const seen = cardForModel(card);
      expect(Object.keys(seen)).toEqual(["card", "type", "title"]);
      expect(parseShape(cardForModelSchema, seen).ok).toBe(true);
      expect(`${seen.type} ${seen.title}`).not.toMatch(/\p{N}/u);
      expect(parseShape(cardForModelSchema, { ...seen, worst: "x" }).ok).toBe(false);
    }
    const result = { ok: true, facts: [], messages: [], passages: [], people: [], draft: null, more: false };
    expect(parseShape(toolResultSchema, { ...result, cards: [cardForModel(all.OPTIONS)] }).ok).toBe(true);
    expect(parseShape(toolResultSchema, { ...result, cards: [all.OPTIONS] }).ok).toBe(false);
  });
});

describe("the shown answer with cards", () => {
  const old = {
    outcome: "ANSWER", ask: "NOTHING", reason: null,
    blocks: [{ kind: "SENTENCE", parts: [{ kind: "FACT", fact: f(), printed: "412.50 USDC · group cash · ledger 12:04" }], sources: [{ kind: "FACT", printed: "412.50 USDC · group cash · ledger 12:04" }] }],
    unknown: [], buttons: [], searched: [], catchUp: null,
  };
  const note = { type: "TEST_LINE", words: TEST_LINE };
  const help = { ...old, blocks: [{ kind: "HELP", title: "t", text: "x" }] };
  const read = (value: unknown) => shownAnswerSchema.safeParse(value);

  it("still reads an answer stored before there were cards, and adds nothing to it", () => {
    const parsed = read(old);
    expect(parsed.success).toBe(true);
    expect(Object.keys(parsed.data!)).not.toContain("cards");
    expect(parsed.data!.closing).toBeNull();
    expect(read({ ...old, blocks: [] }).success).toBe(true);
    expect(read({ ...old, buttons: [{ kind: "SOURCE", messageId: "7b0a7f3e-58a8-4a3f-8a55-7f1a3a0f2b11" }] }).success).toBe(true);
    expect(c()).toBeTruthy();
    expect(NOW).toBeTruthy();
  });
  it("holds whole cards only", () => {
    expect(read({ ...help, cards: [shown(options())] }).success).toBe(true);
    expect(read({ ...help, cards: [cardForModel(options())] }).success).toBe(false);
    expect(read({ ...help, cards: [without(options(), "body", "worst")] }).success).toBe(false);
  });
  it("refuses a mood card beside an options card or a form", () => {
    expect(read({ ...help, cards: [options(), note, mood()] }).success).toBe(false);
    expect(read({ ...help, cards: [mood()] }).success).toBe(true);
    const draft = { kind: "DRAFT", draft: { ref: makeRef("DRAFT", SALT, 0), endsAt: "2026-12-26T10:00:00.000Z", fields: { kind: "DEPOSIT", coin: null, amount: null } } };
    expect(read({ ...help, buttons: [draft] }).success).toBe(true);
    expect(read({ ...help, buttons: [draft], cards: [mood()] }).success).toBe(false);
  });
  it("refuses test and real in one answer without the line between them", () => {
    expect(read({ ...help, cards: [options(), coin()] }).success).toBe(false);
    expect(read({ ...help, cards: [coin(), note, options()] }).success).toBe(false);
    expect(read({ ...help, cards: [options(), note, coin()] }).success).toBe(true);
    // A figure in a sentence is test money too.
    expect(read({ ...old, cards: [coin()] }).success).toBe(false);
    expect(read({ ...old, cards: [note, coin()] }).success).toBe(true);
    expect(read({ ...old, unknown: ["not known · price (XLM) · price feed"], blocks: [], cards: [coin()] }).success).toBe(false);
  });
});
