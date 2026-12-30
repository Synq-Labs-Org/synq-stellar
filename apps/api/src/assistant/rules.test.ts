import { describe, expect, it } from "vitest";
import { CARD_SWITCHES, CHECK_FAILURES } from "@sync-stellar/assistant/shapes";
import { repairWords, RULES, rulesFor } from "./rules.ts";

describe("what Claude is told after a refused answer", () => {
  it.each(CHECK_FAILURES)("says what %s means", (code) => {
    const words = repairWords([{ code, block: null }]);
    expect(words).toMatch(new RegExp(`^The answer was not accepted: ${code}\\. ${code}: .{10,}\\. Answer again in the same shape\\.$`));
  });
  it("names each place once, each meaning once, and no more", () => {
    const words = repairWords([{ code: "DIGIT", block: 0 }, { code: "DIGIT", block: 0 }, { code: "DIGIT", block: 2 }, { code: "SHAPE", block: null }]);
    expect(words).toContain("The answer was not accepted: DIGIT in block 1, DIGIT in block 3, SHAPE. ");
    expect(words.match(/DIGIT: /g)).toHaveLength(1);
  });
});

describe("the standing rules", () => {
  it("name the limits and leave no value unfilled", () => {
    expect(RULES).toContain("At most 6 blocks, 6 refs in a block and 4 in unknown.");
    expect(RULES).not.toMatch(/undefined|\[object|\$\{/);
  });
  it("say when each card is meant, and speak of none that is switched off", () => {
    const names = ["money_options", "coin_facts", "look_back", "mood", "pool_facts", "draft"] as const;
    expect(rulesFor()).toBe(RULES);
    for (const on of names) {
      const words = rulesFor({ cards: { ...CARD_SWITCHES, [on]: true }, coinMarket: false });
      expect(names.filter((name) => words.includes(`\n- ${name}: `))).toEqual([on]);
      expect(words).not.toMatch(/undefined|\[object|\$\{/);
    }
  });
});
