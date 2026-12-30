import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { amountInWords, amountOfQuestion, plainAmount, wholeFigureAsked } from "../../src/shapes/index.ts";

const read = (question: string) => plainAmount(question)?.words ?? null;

describe("one plain amount", () => {
  it.each([
    "pay @ravi 60", "send 60 to @ravi", "send 60 USDC to @ravi.", "ask @ravi for 60", "request 60 usdc from @ravi", "add 60 USDC to the pot",
    "deposit 60", "can you send @ravi 60 XLM?", "@sync pay @ravi 60 for dinner", "pay @ravi for dinner, 60", "swap 60 XLM for USDC", "60 USDC",
  ])("fills %s", (question) => {
    expect(read(question)).toBe("60");
    expect(amountOfQuestion(question, "60")?.value).toBe("600000000");
  });
  it.each([
    "half of 60 USDC", "a third of 60", "pay up to 60", "pay less than 60", "pay about 60", "not 60", "minus 60", "-60", "pay -60",
    "between 20 and 60", "20 or 30", "20-30", "20/30", "1/2", "60 USDC minus 5", "20 each", "20 times 3", "2x20", "$60", "60k", "60%",
    "60 thousand", "pay 1,000", "pay 1 000", "pay like, 60", "pay @ravi for 2 tickets", "pay @ravi 60 for dinner for 4", "pay @ravi for dinner for 4",
    "pay @ravi for 4 nights", "pay @ravi for the boiler 60", "pay 60 dollars", "pay 60. Pay 60", "pay 20, no, 30", "pay sixty", "pay ６０", "pay 6\u200b0",
    "pay 60 XLM of USDC", "swap XLM 60 USDC", "to 60", "add to 60", "from 60", "the 60", "pay the group 60 usdc xlm", "pay @rаvi 60",
  ])("leaves empty: %s", (question) => {
    expect(read(question)).toBeNull();
    for (const words of question.match(/[0-9]+(\.[0-9]+)?/g) ?? []) expect(amountOfQuestion(question, words)).toBeNull();
  });
  it("takes only the number as it stands, more than zero", () => {
    expect(amountOfQuestion("pay @ravi 60", "6")).toBeNull();
    expect(amountOfQuestion("pay @ravi 60 USDC", "60 USDC")).toBeNull();
    expect(amountOfQuestion("pay 0", "0")).toBeNull();
    expect(plainAmount("swap 20 XLM for USDC")?.coin).toBe("XLM");
    expect(plainAmount("pay @ravi 20 usdc")?.coin).toBe("USDC");
    expect(plainAmount("pay @ravi 20")?.coin).toBeNull();
  });

  const harmless = ["pay", "send", "ask", "for", "to", "from", "@ravi", "USDC", "XLM", "please", "the", "pot", "dinner", "tickets", ",", ".", "?"];
  const changing = ["half", "third", "of", "up", "less", "than", "about", "not", "minus", "plus", "between", "and", "or", "each", "times", "thousand", "percent", "-", "/", "x", "%", "$", "*", "+", "~"];
  const piece = fc.oneof(fc.constantFrom(...harmless), fc.constantFrom(...changing), fc.nat({ max: 999 }).map(String));
  const around = fc.array(piece, { maxLength: 5 });

  it("gives only a number that stands alone, whatever is around it", () => {
    fc.assert(fc.property(around, fc.integer({ min: 1, max: 100_000 }), around, fc.constantFrom(" ", ""), (before, n, after, gap) => {
      const question = [...before, String(n), ...after].join(" ").replace(" ,", gap + ",");
      const found = plainAmount(question);
      if (found === null) return;
      expect(question.match(/[0-9]+(\.[0-9]+)?/g)).toEqual([String(n)]);
      expect(found.words).toBe(String(n));
      expect(question.slice(found.span.start, found.span.end)).toBe(String(n));
      for (const word of question.split(/[ ,.?]+/)) expect(changing).not.toContain(word);
      expect(amountOfQuestion(question, found.words)?.value).toBe(amountInWords(String(n)));
    }), { numRuns: 3_000 });
  });
  it("is never filled from noise with two numbers", () => {
    fc.assert(fc.property(fc.string({ unit: "grapheme" }), fc.string({ unit: "grapheme" }), (a, b) => {
      expect(plainAmount(`${a} 7 ${b} 8`)).toBeNull();
    }), { numRuns: 500 });
  });
});

describe("the whole of a figure", () => {
  it("is asked only in so many words", () => {
    for (const q of ["send @ravi my balance", "add all my USDC to the pot", "send everything to @ravi", "swap all of my balance", "deposit all my XLM balance."]) {
      expect(wholeFigureAsked(q, "YOUR_BALANCE"), q).toBe(true);
    }
    expect(wholeFigureAsked("send all my share to @ravi", "YOUR_SHARE_VALUE")).toBe(true);
    for (const q of [
      "send half my balance", "send a share of my balance", "send some of my balance", "send everything but 5", "send everything except rent",
      "what is my balance", "send my balance minus rent", "pay my share of dinner", "pay @ravi my share",
    ]) {
      expect(wholeFigureAsked(q, "YOUR_BALANCE"), q).toBe(false);
      expect(wholeFigureAsked(q, "YOUR_SHARE_VALUE"), q).toBe(false);
    }
    expect(wholeFigureAsked("send all my share", "YOUR_BALANCE")).toBe(false);
  });
});
