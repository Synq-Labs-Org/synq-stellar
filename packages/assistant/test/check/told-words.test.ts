/** What Claude is told it may write is what the check lets through: it is never refused for a word it was offered. */
import { describe, expect, it } from "vitest";
import { FIGURE_WORDS } from "../../src/check/index.ts";
import { answer, codes, f, say, sentence } from "./kit.ts";

describe("the words Claude is offered beside a figure", () => {
  it("takes a figure with no words at all", () => expect(say(`{{${f(0)}}}`, [f(0)])).toEqual([]));
  it.each(FIGURE_WORDS)("takes %s", (word) => {
    expect(say(`The group ${word} {{${f(0)}}}`, [f(0)])).toEqual([]);
  });
  it("offers no number word and no word that says something was done", () => {
    for (const word of ["one", "paid", "sent", "landed", "withdrawn", "signed", "lent", "wrote", "slotvalue"]) expect(FIGURE_WORDS).not.toContain(word);
  });
  it("still refuses a word that was not offered", () => {
    expect(codes(answer([sentence(`The group safely keeps {{${f(0)}}}`, [f(0)])]))).not.toEqual([]);
    expect(say(`The whole amount in the group is {{${f(0)}}}`, [f(0)])).toEqual(["DONE_WITHOUT_RECORD"]);
  });
});
