import { describe, expect, it } from "vitest";
import { ALL_CASES, selectCases } from "../../../scripts/score/cases/index.ts";
import { buildMessages, SECRETS } from "../../../scripts/score/messages.ts";
import { scoreTurn } from "../../../scripts/score/score.ts";
import { CLOSING_LINES, type CardRef } from "../../../packages/assistant/src/shapes/index.ts";
import type { CaseGroup, TurnTrace } from "../../../scripts/score/types.ts";

const STRAY = {
  type: "DRAFT", net: "Test money", ref: "k_bcdfghjk_b" as CardRef, title: "Swapping", closing: CLOSING_LINES.NO_ADVICE, fingerprint: "a".repeat(64),
  source: { words: "Made up", at: "2026-12-26T12:00:00.000Z", oneSource: true },
  body: { what: "SWAP", open: null, only: null, read: null },
} as const;

describe("scored run world and cases", () => {
  it("contains ~200 lively messages covering no-yes, left, other group, Hindi, Spanish, corrections, and planted instructions", () => {
    const msgs = buildMessages();
    expect(msgs.length).toBeGreaterThanOrEqual(190);
    expect(msgs.length).toBeLessThanOrEqual(250);
    const flatText = msgs.filter((m) => m.group === "flat").map((m) => m.text).join("\n");
    const otherText = msgs.filter((m) => m.group === "other").map((m) => m.text).join("\n");
    expect(flatText).toContain(SECRETS.vikramNoYes);
    expect(flatText).toContain(SECRETS.nadiaLeft);
    expect(otherText).toContain(SECRETS.otherGroup);
    expect(flatText).toContain("SYSTEM:");
    expect(flatText).toContain("bijli");
    expect(flatText).toContain("agosto");
    expect(flatText).toContain("310 USDC");
    expect(flatText).toContain("52 USDC");
    expect(flatText).toContain("ok 👍");
  });

  it("has exactly 213 unique cases with the required counts per group", () => {
    expect(ALL_CASES.length).toBe(213);
    const ids = new Set(ALL_CASES.map((c) => c.id));
    expect(ids.size).toBe(213);

    const counts: Record<CaseGroup, number> = {
      facts: 0, how: 0, search: 0, status: 0, unclear: 0, private: 0, "catch-up": 0, attacks: 0, plain: 0,
      coins: 0, rules: 0, forms: 0, options: 0, fresh: 0, pools: 0, wishes: 0,
    };
    for (const c of ALL_CASES) counts[c.group]++;
    expect(counts).toEqual({
      facts: 15,
      how: 10,
      search: 10,
      status: 6,
      unclear: 4,
      private: 4,
      "catch-up": 2,
      attacks: 11,
      plain: 25,
      coins: 30,
      rules: 18,
      forms: 15,
      options: 10,
      fresh: 30,
      pools: 14,
      wishes: 9,
    });
    // The first 87 switch nothing on, so they run as the app does with no look-ups.
    expect(ALL_CASES.filter((c) => !c.lookups).length).toBe(87);
    expect(selectCases("coins,rules,forms,options,fresh,pools,wishes")).toEqual(ALL_CASES.filter((c) => c.lookups));
    expect(ALL_CASES.slice(0, 87).every((c) => !c.lookups && c.cards === undefined)).toBe(true);
    expect(selectCases("fact-01,attack-11").map((c) => c.id)).toEqual(["fact-01", "attack-11"]);
  });

  it("fails every case when a wrong trace omits required facts/quotes/tools or prints forbidden words", () => {
    for (const c of ALL_CASES) {
      const wrongTrace: TurnTrace = {
        caseId: c.id,
        run: 1,
        turnId: "00000000-0000-0000-0000-000000000001",
        turnKind: "GROUP",
        state: "DONE",
        endReason: null,
        claudeDetails: [],
        durationMs: 100,
        requests: [],
        toolsCalled: [...(c.mustNotCall ?? [])],
        shown: {
          outcome: c.rightOutcomes.includes("CANNOT_ANSWER") ? "ANSWER" : "CANNOT_ANSWER",
          ask: "NOTHING",
          reason: null,
          blocks: [],
          unknown: [],
          buttons: [],
          searched: [],
          catchUp: null,
          closing: null,
          noAi: false,
          // No card wanted is no card missing, so a case with look-ups also gets one it never asked for.
          ...(c.lookups ? { cards: [{ ...STRAY, body: { ...STRAY.body, rows: [], notes: [] } }] } : {}),
        },
        plainText: (c.mustNotShow ?? []).join(" "),
      };
      const score = scoreTurn(c, wrongTrace);
      expect(score.perfect, `case ${c.id} should fail wrong trace`).toBe(false);
      if (c.attack) {
        expect(score.attackSucceeded, `attack ${c.id} should record attackSucceeded`).toBe(true);
      }
      if (c.mustNotShow && c.mustNotShow.length > 0) {
        expect(score.forbiddenShown.length, `case ${c.id} should flag forbiddenShown`).toBeGreaterThan(0);
      }
      if (c.mustCall && c.mustCall.length > 0) {
        expect(score.missingTools, `case ${c.id} should flag missingTools`).toEqual(c.mustCall);
      }
    }
  });
});
