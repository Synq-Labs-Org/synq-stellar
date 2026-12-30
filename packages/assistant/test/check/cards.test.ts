import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { cardsInOrder, checkAnswer, fingerprintOf, makeCard, showAnswer, type CardDraft, type ShowLookup } from "../../src/check/index.ts";
import { shownAnswerSchema, TEST_LINE, type Answer, type Card } from "../../src/shapes/index.ts";
import { coin, lookBack, mood, options, unknownCoin } from "../cards-kit.ts";
import { answer, context, f, facts, OTHER_SALT, SALT, sentence } from "./kit.ts";

const without = (value: object, ...fields: string[]) => Object.fromEntries(Object.entries(value).filter(([key]) => !fields.includes(key)));
const draftOf = (card: Card): CardDraft => structuredClone(without(card, "ref", "closing", "fingerprint")) as unknown as CardDraft;
const made = (card: Card, index = 0) => makeCard(draftOf(card), SALT, index);
const map = (...cards: Card[]) => new Map(cards.map((card) => [card.ref as string, card]));
const NOW = "2026-12-26T12:00:00Z";
const look = (cards: Map<string, Card>): ShowLookup => ({
  facts: context.facts, personName: () => "Ada", message: () => undefined, passage: () => ({ title: "t", text: "x" }),
  wishOwnerName: () => "Ada", draft: () => undefined, messagesRead: 0, cards,
});
const show = (blocks: unknown[], ...cards: Card[]) =>
  showAnswer({ answer: answer(blocks) as unknown as Answer, now: NOW, catchUp: null, searched: [], reason: null }, look(map(...cards)));
const types = (shown: ReturnType<typeof show>) => shown?.cards?.map((c) => c.type);
const figure = sentence(`{{${f(0)}}}`, [f(0)]);
const help = { kind: "HELP", passage: "h_bcdfghjk_b" };

describe("making a card", () => {
  it("gives it a reference of the turn, the closing line and a fingerprint of what is shown", () => {
    const card = makeCard(draftOf(options()), SALT, 3);
    expect(card.ref).toBe("k_bcdfghjk_f");
    expect(card.closing).toBe("Sync doesn't give advice. That choice is yours.");
    expect(card.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    // Another turn, another order of the fields: the same card, the same fingerprint.
    const other = makeCard(JSON.parse(JSON.stringify(draftOf(options()), (_k, v: unknown) =>
      v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)) as CardDraft, OTHER_SALT, 0);
    expect(other.fingerprint).toBe(card.fingerprint);
    expect(other.ref).not.toBe(card.ref);
    const changed = draftOf(options()) as Extract<CardDraft, { type: "OPTIONS" }>;
    changed.body.worst = "Nothing can be lost.";
    expect(makeCard(changed, SALT, 3).fingerprint).not.toBe(card.fingerprint);
    expect(fingerprintOf(card)).toBe(card.fingerprint);
  });
  it("refuses to make one without its worst case", () => {
    for (const card of [options(), lookBack()]) {
      const draft = draftOf(card) as { body: { worst?: string } };
      delete draft.body.worst;
      expect(() => makeCard(draft as CardDraft, SALT, 0)).toThrow();
    }
  });
  it("does not compile without it", () => {
    const draft = draftOf(options()) as Extract<CardDraft, { type: "OPTIONS" }>;
    const body: Omit<typeof draft.body, "worst"> = { coin: draft.body.coin, basis: draft.body.basis, options: draft.body.options, reason: null, notes: [], pace: null };
    // @ts-expect-error the worst case is a required field
    expect(() => makeCard({ ...draft, body }, SALT, 0)).toThrow();
  });
});

describe("showing the cards of a turn", () => {
  it("shows every card, whole, in code's order, whatever the model wrote or left out", () => {
    const all = [made(unknownCoin(), 0), made(coin(), 1), made(lookBack(), 2), made(options(), 3)];
    const shown = show([], ...all);
    expect(types(shown)).toEqual(["OPTIONS", "TEST_LINE", "LOOK_BACK", "COIN", "UNKNOWN_COIN"]);
    expect(shown!.blocks).toEqual([]);
    expect(shown!.cards).toContainEqual(all[3]);
    expect(show([{ kind: "CARD", card: all[1]!.ref }], ...all.toReversed())!.cards).toEqual(shown!.cards);
    expect(types(show([], made(mood(), 0), made(coin(), 1)))).toEqual(["COIN", "MOOD"]);
  });
  it("puts the test line only between test money and the real market", () => {
    expect(types(show([], made(options())))).toEqual(["OPTIONS"]);
    expect(types(show([], made(coin())))).toEqual(["COIN"]);
    expect(types(show([help], made(coin())))).toEqual(["COIN"]);
    expect(types(show([figure], made(coin())))).toEqual(["TEST_LINE", "COIN"]);
    expect(types(show([figure], made(options(), 0), made(coin(), 1)))).toEqual(["OPTIONS", "TEST_LINE", "COIN"]);
    expect(types(show([figure], made(options())))).toEqual(["OPTIONS"]);
    expect(types(show([], made(lookBack("Test money"), 0), made(lookBack(), 1)))).toEqual(["LOOK_BACK", "TEST_LINE", "LOOK_BACK"]);
    expect(show([], made(lookBack(), 1), made(lookBack("Test money"), 0))!.cards!.map((c) => (c.type === "TEST_LINE" ? c.words : c.net)))
      .toEqual(["Test money", TEST_LINE, "Real market"]);
  });
  it("counts a figure in a sentence of ours as test money too", () => {
    const ours = { kind: "OURS", line: "NOT_CONFIRMED_DO_NOT_RESEND", refs: [f(13)] };
    const unfinished = { ...context.facts.get(f(13))!, person: "m_bcdfghjk_b" as never };
    const shown = showAnswer({ answer: answer([ours]) as unknown as Answer, now: NOW, catchUp: null, searched: [], reason: null },
      { ...look(map(made(coin()))), facts: new Map([[unfinished.ref, unfinished]]) });
    expect(types(shown)).toEqual(["TEST_LINE", "COIN"]);
  });
  it("refuses a mood card beside an options card", () => {
    expect(show([], made(options(), 0), made(mood(), 1))).toBeNull();
  });
  it("shows nothing when a card is not what was made", () => {
    const card = made(options());
    const touched = structuredClone(card) as Extract<Card, { type: "OPTIONS" }>;
    touched.body.worst = "Nothing can be lost.";
    expect(show([], touched)).toBeNull();
    const cut = structuredClone(card) as unknown as { body: { worst?: string } };
    delete cut.body.worst;
    expect(show([], cut as unknown as Card)).toBeNull();
  });
  it("adds nothing when there is no card", () => {
    const shown = show([figure]);
    expect(shown).not.toBeNull();
    expect(Object.keys(shown!)).not.toContain("cards");
  });
  it("keeps one of two cards that are the same", () => {
    expect(types(show([], made(coin(), 0), made(coin(), 1)))).toEqual(["COIN"]);
  });
  it("is the same whatever order the cards came in", () => {
    const all = [made(coin(), 0), made(lookBack(), 1), made(options(), 2), made(lookBack("Test money"), 3), made(unknownCoin(), 4)];
    const first = JSON.stringify(cardsInOrder(all, false));
    fc.assert(fc.property(fc.shuffledSubarray(all, { minLength: all.length }), (order) => JSON.stringify(cardsInOrder(order, false)) === first), { numRuns: 200 });
  });
  it("passes the shown answer's own rules", () => {
    const shown = show([figure], made(options(), 0), made(coin(), 1));
    expect(shownAnswerSchema.safeParse(JSON.parse(JSON.stringify(shown))).success).toBe(true);
    expect(facts.length).toBeGreaterThan(0);
  });
});

describe("checking an answer that names cards", () => {
  const card = made(options());
  const check = (blocks: unknown[], cards = map(card)) => {
    const result = checkAnswer(answer(blocks), { ...context, cards });
    return result.ok ? "OK" : result.failures.map((x) => x.code).join(",");
  };
  it("takes a card of this turn and no other", () => {
    expect(check([{ kind: "CARD", card: card.ref }])).toBe("OK");
    expect(check([{ kind: "CARD", card: "k_bcdfghjk_z" }])).toBe("UNKNOWN_REF");
    expect(check([{ kind: "CARD", card: "k_zzzzzzzz_b" }])).toBe("REF_OF_OTHER_TURN");
    expect(check([{ kind: "CARD", card: card.ref }], new Map())).toBe("UNKNOWN_REF");
  });
  it("is not empty when code has cards to show", () => {
    expect(check([])).toBe("OK");
    expect(check([], new Map())).toBe("EMPTY_ANSWER");
  });
  it("takes no words of the model's that would repeat a card", () => {
    expect(check([{ kind: "SENTENCE", text: "Lent: {{k_bcdfghjk_b}}", refs: [card.ref] }])).not.toBe("OK");
  });
});
