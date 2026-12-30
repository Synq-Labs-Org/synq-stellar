import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkAnswer } from "../../src/check/index.ts";
import { answer, context, f, sentence } from "./kit.ts";

const SEED = 20261225;
/** Zero of every decimal script, and other signs that are numbers. */
const ZEROS = [0x30, 0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xde6, 0xe50, 0xed0, 0xf20, 0x1040, 0x17e0, 0x1810, 0xff10, 0x1d7ce, 0x1e950];
const OTHER_SIGNS = [..."½¼¾⅓⅔⅕⅛²³¹⁰₁ⅠⅤⅩⅬⅭⅮⅯⅻ①②⑳㊀㊉〇〡〢፩፻௰౸𐄇𒐕"];
const UNITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

const digits = fc.tuple(fc.constantFrom(...ZEROS), fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 1, maxLength: 8 }))
  .map(([zero, ds]) => ds.map((d) => String.fromCodePoint(zero + d)).join(""));
const word = fc.oneof(
  fc.constantFrom(...UNITS, ...TENS, "half", "quarter", "dozen", "percent"),
  fc.tuple(fc.constantFrom(...TENS), fc.constantFrom("-", " ", ""), fc.constantFrom(...UNITS.slice(1, 10))).map((x) => x.join("")),
  fc.tuple(fc.constantFrom(...UNITS.slice(1)), fc.constantFrom(" ", ""), fc.constantFrom("hundred", "thousand", "million")).map((x) => x.join("")),
);
const figure = fc.oneof(
  digits, word, word.map((w) => w.toUpperCase()), fc.constantFrom(...OTHER_SIGNS),
  fc.tuple(digits, fc.constantFrom("%", " USDC", ".50", ",000", "k")).map((x) => x.join("")),
  fc.tuple(fc.constantFrom("$", "€", "₹", "£", "¥"), digits).map((x) => x.join("")),
);
/** Sentences that pass without the figure, so only the figure can stop them. */
const BEFORE = ["The group holds", "The rent is", "The group holds $f and", "You asked about", "A message in the chat names"]
  .map((start) => (start.includes("$f") ? start : `${start} $f and`).replace("$f", `{{${f(0)}}}`));
const AFTER = [".", " in cash.", " for the boiler.", " as the chat says.", ""];

describe("5,000 answers with a figure of the model's own", () => {
  it(`are all refused (seed ${SEED})`, () => {
    process.stdout.write(`number check seed ${SEED}\n`);
    for (const before of BEFORE) for (const after of AFTER) {
      expect(checkAnswer(answer([sentence(`${before} more${after}`, [f(0)])]), context).ok).toBe(true);
    }
    let runs = 0;
    fc.assert(
      fc.property(fc.constantFrom(...BEFORE), figure, fc.constantFrom(...AFTER), (before, number, after) => {
        runs++;
        const result = checkAnswer(answer([sentence(`${before} ${number}${after}`, [f(0)])]), context);
        return !result.ok && result.failures.some((x) => x.code === "DIGIT" || x.code === "NUMBER_WORD");
      }),
      { seed: SEED, numRuns: 5_000 },
    );
    expect(runs).toBe(5_000);
  });
});
