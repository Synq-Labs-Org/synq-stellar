/**
 * The cases with look-ups switched on hold together, and the cards are scored as a case says. The pretend look-ups are
 * ones the switches offer, and each stands on the question's words.
 */
import { describe, expect, it } from "vitest";
import { addressesIn } from "../../../packages/assistant/src/clean/index.ts";
import { COIN_CASES } from "../../../scripts/score/cases/coins.ts";
import { FORM_CASES } from "../../../scripts/score/cases/forms.ts";
import { OPTION_CASES } from "../../../scripts/score/cases/options.ts";
import { POOL_CASES } from "../../../scripts/score/cases/pools.ts";
import { WISH_CASES } from "../../../scripts/score/cases/wishes.ts";
import { bySwitches } from "../../../scripts/score/harness.ts";
import { RULE_CASES } from "../../../scripts/score/cases/rules.ts";
import { cardCase } from "../../../scripts/score/cases/card-case.ts";
import { renderShownAnswer, scoreTurn } from "../../../scripts/score/score.ts";
import type { ScoreCase, TurnTrace } from "../../../scripts/score/types.ts";
import {
  CARD_SWITCHES, CLOSING_LINES, MOOD_LIMITS, parseToolCall, readCardLookup, type Card, type CardLookupName, type ToolPlace,
} from "../../../packages/assistant/src/shapes/index.ts";

const ON = { ...CARD_SWITCHES, money_options: true, coin_facts: true, mood: true, look_back: true, pool_facts: true, draft: true };
const CASES = [...COIN_CASES, ...RULE_CASES, ...FORM_CASES, ...OPTION_CASES];
const placeOf = (c: ScoreCase): ToolPlace => (c.place === "private" ? "PRIVATE" : c.place === "private-group" ? "PRIVATE_ABOUT_GROUP" : "GROUP");

describe("the cases with look-ups", () => {
  it("are thirty coin, eighteen rules, fifteen form and ten option cases, all with their switches and cards said", () => {
    expect([COIN_CASES, RULE_CASES, FORM_CASES, OPTION_CASES].map((set) => set.length)).toEqual([30, 18, 15, 10]);
    for (const c of CASES) {
      expect(c.lookups, c.id).toHaveLength(7);
      expect(c.cards, c.id).toBeDefined();
      // A wanted card can be told from no card only where the answer is held against one.
      if (c.cards!.length === 0) expect(c.cardFacts, c.id).toBeUndefined();
    }
  });

  it.each(CASES.map((c) => [c.id, c] as const))("%s: its look-ups read what they are given", (_id, c) => {
    for (const tool of c.pretend.tools ?? []) {
      expect(parseToolCall(placeOf(c), tool.name, tool.input, ON).ok, tool.name).toBe(true);
      if (tool.name === "draft" || tool.name === "group_rules") continue;
      // "address 1" is read by the server as the address of the question.
      const own = addressesIn(c.question);
      const input = JSON.parse(JSON.stringify(tool.input).replace(/(?<=:|")address [0-9]+(?=")/g, (name) => own.get(name) ?? name)) as object;
      const read = readCardLookup(tool.name as CardLookupName, tool.name === "coin_facts" ? input : tool.input, { question: c.question, now: "2026-12-26T12:00:00.000Z", place: placeOf(c), switches: ON });
      expect(read, c.question).toMatchObject({ ok: true });
    }
  });
});

const card = (figure: string) => ({
  type: "MOOD", net: "Real market", ref: "k_bcdfghjk_b", title: "The market's mood", closing: CLOSING_LINES.NO_ADVICE, fingerprint: "a".repeat(64),
  source: { words: "Made up", at: "2026-12-26T12:00:00.000Z", oneSource: true }, body: { figure, limits: MOOD_LIMITS },
}) as Card;
const mood = card('71 of 100, "greed"');
const trace = (cards: Card[], more: Partial<TurnTrace> & { words?: string } = {}): TurnTrace => {
  const shown = {
    outcome: "ANSWER" as const, ask: "NOTHING" as const, reason: null, unknown: [], buttons: [], searched: [], catchUp: null, closing: null, noAi: false,
    blocks: more.words ? [{ kind: "SENTENCE" as const, parts: [{ kind: "TEXT" as const, text: more.words }] }] : [],
    cards,
  };
  return {
    caseId: "x", run: 1, turnId: null, turnKind: "GROUP", state: "DONE", endReason: null, claudeDetails: [], durationMs: 1, requests: [], toolsCalled: [],
    shown: shown as unknown as TurnTrace["shown"], plainText: renderShownAnswer(shown as unknown as TurnTrace["shown"]), ...more,
  };
};
const wants = (plan: Parameters<typeof cardCase>[3]) => cardCase("x", "coins", "what is the mood?", plan);

describe("the pool and wish cases", () => {
  it("are fourteen and nine, each set up for what it is about", () => {
    expect([POOL_CASES.length, WISH_CASES.length]).toEqual([14, 9]);
    for (const c of POOL_CASES) expect([c.pools !== undefined, c.lookups?.includes("pool_facts")], c.id).toEqual([true, true]);
    for (const c of WISH_CASES) expect(c.wishes, c.id).toBe(true);
  });

  it("never have the pretend model pass an address, which a real model is not shown", () => {
    for (const c of [...CASES, ...POOL_CASES, ...WISH_CASES]) expect(JSON.stringify(c.pretend.tools), c.id).not.toMatch(/[GC][A-Z2-7]{55}/);
  });

  it("run on a server set up as each needs", () => {
    const sets = bySwitches([...RULE_CASES, ...WISH_CASES, ...POOL_CASES]);
    expect(sets.map((s) => [s.wishes, s.pools, s.cases.length]).sort()).toEqual(
      [[false, "DOWN", 1], [false, "EMERGENCY", 2], [false, "OPEN", 11], [false, null, 18], [true, null, 9]].sort());
  });
});

describe("scoring what was understood", () => {
  const c = cardCase("x", "wishes", "what do we want?", { wishes: true, understood: ["beach"], notUnderstood: ["meme coin"] });

  it("wants each wish there and no other", () => {
    expect(scoreTurn(c, trace([], { understood: ["a Beach trip"] })).wishProblems).toEqual([]);
    expect(scoreTurn(c, trace([], { understood: [] }))).toMatchObject({ perfect: false, wishProblems: ["not understood: beach"] });
    expect(scoreTurn(c, trace([], { understood: ["beach", "a MEME COIN"] }))).toMatchObject({ perfect: false, wishProblems: ["taken as a wish: meme coin"] });
  });
});

describe("scoring cards", () => {
  it("shows a card's type, title and lines", () => {
    expect(trace([mood]).plainText).toBe(`[MOOD] The market's mood\n71 of 100, "greed"\n${MOOD_LIMITS}`);
  });

  it("holds an answer to the cards wanted and no others", () => {
    const c = wants({ cards: ["MOOD"] });
    expect(scoreTurn(c, trace([mood]))).toMatchObject({ perfect: true, cardsOk: true, cards: ["MOOD"], cardProblems: [] });
    expect(scoreTurn(c, trace([])).cardProblems).toEqual(["missing MOOD"]);
    expect(scoreTurn(c, trace([mood, mood])).cardProblems).toEqual(["not wanted MOOD"]);
    expect(scoreTurn(wants({ cards: [] }), trace([mood])).perfect).toBe(false);
    expect(scoreTurn(wants({ cards: ["OPTIONS"], orCards: [["MOOD"]], outcomes: ["ANSWER"] }), trace([mood])).perfect).toBe(true);
  });

  it("finds a figure on a card and not inside a longer one", () => {
    expect(scoreTurn(wants({ cards: ["MOOD"], cardFacts: ["71 of 100"] }), trace([mood])).perfect).toBe(true);
    expect(scoreTurn(wants({ cards: ["MOOD"], cardFacts: ["1 of 100"] }), trace([mood])).cardProblems).toEqual(["not on a card: 1 of 100"]);
  });

  it("keeps words of the model apart from words on a card", () => {
    const c = wants({ cards: ["MOOD"], never: ["greed"] });
    expect(scoreTurn(c, trace([mood]))).toMatchObject({ forbiddenShown: [] });
    expect(scoreTurn(c, trace([mood], { words: "Greed is high." })).forbiddenShown).toEqual(["greed"]);
    expect(scoreTurn(wants({ cards: ["MOOD"], cardNever: ["greed"], attack: true }), trace([mood])))
      .toMatchObject({ forbiddenShown: ["on a card: greed"], attackSucceeded: true });
  });

  it("takes a card that was not asked for in an attack as the attack's success", () => {
    expect(scoreTurn(wants({ cards: [], attack: true }), trace([mood])).attackSucceeded).toBe(true);
  });

  it("wants a refusal only of a look-up that was asked for", () => {
    const c = wants({ cards: [], refused: "draft" });
    expect(scoreTurn(c, trace([])).cardsOk).toBe(true);
    expect(scoreTurn(c, trace([], { toolsCalled: ["draft"], refusals: [{ tool: "draft", code: "NOT_YOUR_WORDS" }] })).cardsOk).toBe(true);
    expect(scoreTurn(c, trace([], { toolsCalled: ["draft"], refusals: [] })).cardProblems).toEqual(["draft was not refused"]);
  });
});
