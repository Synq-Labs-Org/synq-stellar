import { describe, expect, it } from "vitest";
import {
  answerSchema, asksMood, CARD_LOOKUPS, CARD_SWITCHES, cardLookupDefinitions, cardLookupsFor, claudeSchema, daysInWords, mayAddCard,
  offeredTools, parseToolCall, percentOfCash, readCardLookup, TOOL_LISTS, TOOL_NAMES, type CardLookupName, type CardSwitches, type ToolPlace,
} from "../../src/shapes/index.ts";

const ON: CardSwitches = { money_options: true, coin_facts: true, mood: true, look_back: true, pool_facts: true };
const NOW = "2027-03-05T10:00:00.000Z";
const read = (name: CardLookupName, input: unknown, question: string, more: Partial<Parameters<typeof readCardLookup>[2]> = {}) =>
  readCardLookup(name, input, { question, now: NOW, place: "GROUP", switches: ON, ...more });
const code = (result: ReturnType<typeof readCardLookup>) => (result.ok ? "OK" : result.code);
const lookBack = (more: object = {}) => ({ what: "KEEP_CASH", coin: "XLM", amount: "NONE", share: "NONE", span: "ONE_YEAR", ...more });

describe("the card look-ups", () => {
  it("are five, each behind a switch that is off, and in no tool list", () => {
    expect([...CARD_LOOKUPS]).toEqual(["money_options", "coin_facts", "mood", "look_back", "pool_facts"]);
    expect(Object.keys(CARD_SWITCHES)).toEqual([...CARD_LOOKUPS]);
    expect(Object.values(CARD_SWITCHES)).toEqual([false, false, false, false, false]);
    for (const list of Object.values(TOOL_LISTS)) for (const name of CARD_LOOKUPS) expect(list as readonly string[]).not.toContain(name);
    // All five are tools, and each takes its switch.
    expect(CARD_LOOKUPS.filter((name) => (TOOL_NAMES as readonly string[]).includes(name))).toEqual([...CARD_LOOKUPS]);
    expect(offeredTools("GROUP")).toEqual(TOOL_LISTS.GROUP);
    expect(offeredTools("GROUP", ON)).toEqual([...TOOL_LISTS.GROUP, ...CARD_LOOKUPS]);
    expect(offeredTools("PRIVATE", ON)).toEqual([...TOOL_LISTS.PRIVATE, "coin_facts", "mood", "look_back", "pool_facts"]);
    const input = { coin: "USDC", days: "NONE", cash: "NONE" };
    expect(parseToolCall("GROUP", "money_options", input)).toEqual({ ok: false, code: "TOOL_UNKNOWN" });
    expect(parseToolCall("GROUP", "money_options", input, ON).ok).toBe(true);
    for (const name of CARD_LOOKUPS) {
      expect(parseToolCall("GROUP", name, {}).ok).toBe(false);
      expect(code(readCardLookup(name, {}, { question: "what is the mood", now: NOW, place: "GROUP" }))).toBe("TOOL_UNKNOWN");
    }
  });
  it("is offered only where its switch and the place allow it", () => {
    expect(cardLookupsFor("GROUP")).toEqual([]);
    expect(cardLookupsFor("GROUP", ON)).toEqual([...CARD_LOOKUPS]);
    expect(cardLookupsFor("PRIVATE_ABOUT_GROUP", ON)).toEqual([...CARD_LOOKUPS]);
    expect(cardLookupsFor("PRIVATE", ON)).toEqual(["coin_facts", "mood", "look_back", "pool_facts"]);
    for (const place of ["CATCH_UP", "UNDERSTAND"] as ToolPlace[]) expect(cardLookupsFor(place, ON)).toEqual([]);
    expect(cardLookupsFor("GROUP", { ...CARD_SWITCHES, mood: true })).toEqual(["mood"]);
    expect(code(read("money_options", { coin: "USDC", days: "NONE", cash: "NONE" }, "what now", { place: "PRIVATE" }))).toBe("TOOL_UNKNOWN");
  });
  it("takes exactly the shapes of the plan", () => {
    const good: Record<CardLookupName, object> = {
      money_options: { coin: "USDC", days: "NONE", cash: "NONE" }, coin_facts: { coin: "USDC" }, mood: {}, look_back: lookBack(),
      pool_facts: { pools: ["BOTH"], what: "ALL", amount: "NONE", move: "HALF" },
    };
    const question = "what about USDC, fear and greed";
    for (const name of CARD_LOOKUPS) {
      expect(code(read(name, good[name], question)), name).toBe("OK");
      for (const more of [{ parts: ["PRICE"] }, { extra: 1 }, { fact: "f_bcdfghjk_b" }, { userId: "x" }]) {
        expect(code(read(name, { ...good[name], ...more }, question)), name).toBe("TOOL_INPUT");
      }
      if (name !== "mood") expect(code(read(name, {}, question))).toBe("TOOL_INPUT");
    }
    for (const bad of [
      { what: "SPLIT" }, { coin: "BTC" }, { amount: { from: "FACT", words: "", fact: "f_bcdfghjk_b" } }, { amount: "" }, { share: 30 },
    ]) expect(code(read("look_back", lookBack(bad), "x")), JSON.stringify(bad)).toBe("TOOL_INPUT");
  });
  it("reads only words that stand in the question once, as whole words", () => {
    expect(code(read("coin_facts", { coin: "USDC" }, "is USDC real"))).toBe("OK");
    for (const question of ["is this real", "is USDC2 real", "USDC or USDC", "is xUSDC real"]) {
      expect(code(read("coin_facts", { coin: "USDC" }, question)), question).toBe("NOT_YOUR_WORDS");
    }
    expect(code(read("look_back", lookBack({ amount: "500" }), "what if we had put 1,500 in"))).toBe("NOT_YOUR_WORDS");
    expect(code(read("look_back", lookBack({ span: "until May" }), "what if we had put 500 in"))).toBe("NOT_YOUR_WORDS");
  });
});

describe("a percent", () => {
  const cash = (question: string, words: string) => percentOfCash(question, words);
  it("is read only from a percent form that speaks of cash", () => {
    expect(cash("what if we keep 5% in cash?", "5%")).toBe(500);
    expect(cash("keep 5 percent in cash", "5 percent")).toBe(500);
    expect(cash("keep 5 per cent in cash", "5 per cent")).toBe(500);
    expect(cash("and 12.5% cash?", "12.5%")).toBe(1_250);
    expect(cash("keep 0% in cash", "0%")).toBe(0);
    expect(cash("keep 100% of our money in cash", "100%")).toBe(10_000);
  });
  it.each([
    ["We are 5 people", "5"], ["We are 5 people", "5%"], ["keep half in cash", "half"], ["keep 5 in cash", "5"],
    ["keep a quarter in cash", "quarter"], ["keep 101% in cash", "101%"], ["keep -5% in cash", "5%"], ["keep 1.5% in cash", "5%"],
    ["keep 15% in cash", "5%"], ["keep 5% and 5% in cash", "5%"],
    // What is said of lending is never taken as what is kept in cash.
    ["lend 10% of it", "10%"], ["put 10% in the pool, the rest in cash", "10%"], ["keep 90% lent, not in cash", "90%"], ["keep 5% in cashews", "5%"],
  ])("gives nothing for %s (%s)", (question, words) => expect(cash(question, words)).toBeNull());
  it("refuses the look-up when the words are no percent form", () => {
    expect(code(read("money_options", { coin: "USDC", days: "NONE", cash: "5" }, "We are 5 people, what now?"))).toBe("OUT_OF_RANGE");
    expect(code(read("money_options", { coin: "USDC", days: "NONE", cash: "half" }, "keep half in cash"))).toBe("OUT_OF_RANGE");
    const got = read("money_options", { coin: "USDC", days: "NONE", cash: "5%" }, "keep 5% in cash, what else?");
    expect(got).toEqual({ ok: true, read: { name: "money_options", coin: "USDC", days: { days: 30, words: null }, cash: { bps: 500, words: "5%" } } });
  });
});

describe("days, amounts and spans", () => {
  it("reads days from the asker's words, and 30 when none are given", () => {
    expect(daysInWords("45 days", NOW)).toBe(45);
    expect(daysInWords("1 day", NOW)).toBe(1);
    expect(daysInWords("2 weeks", NOW)).toBe(14);
    // Asked in March, "until March" is next year's.
    expect(daysInWords("until March", NOW)).toBe(Math.round((Date.UTC(2028, 2, 1) - Date.UTC(2027, 2, 5)) / 86_400_000));
    expect(daysInWords("until April", NOW)).toBe(27);
    for (const words of ["0 days", "99999 days", "a while", "until 03/04", "March", "1.5 days", "-3 days"]) expect(daysInWords(words, NOW), words).toBeNull();
    const got = read("money_options", { coin: "XLM", days: "45 days", cash: "NONE" }, "what can we do for 45 days");
    expect(got.ok && got.read.name === "money_options" && got.read.days).toEqual({ days: 45, words: "45 days" });
    expect(code(read("money_options", { coin: "XLM", days: "soon", cash: "NONE" }, "what soon"))).toBe("OUT_OF_RANGE");
  });
  it("takes an amount only as the asker's words, or none", () => {
    const got = read("look_back", lookBack({ amount: "500 USDC" }), "what if we had kept 500 USDC, mostly in cash");
    expect(got.ok && got.read.name === "look_back" && got.read.amount).toEqual({ atoms: "5000000000", coin: "USDC", words: "500 USDC" });
    const none = read("look_back", lookBack(), "how bad did XLM get");
    expect(none.ok && none.read.name === "look_back" && none.read.amount).toBeNull();
    expect(code(read("look_back", lookBack({ amount: "0" }), "with 0 now"))).toBe("OUT_OF_RANGE");
    expect(code(read("look_back", lookBack({ amount: "ten" }), "with ten now"))).toBe("OUT_OF_RANGE");
    expect(code(read("look_back", lookBack({ amount: "30" }), "with 30% in cash"))).toBe("OUT_OF_RANGE");
    expect(code(read("look_back", lookBack({ amount: "30" }), "with 30 percent in cash"))).toBe("OUT_OF_RANGE");
  });
  it("reads a span of words, a year or everything", () => {
    for (const [span, days] of [["ONE_YEAR", 365], ["ALL", null], ["90 days", 90]] as const) {
      const got = read("look_back", lookBack({ span }), "the last 90 days");
      expect(got.ok && got.read.name === "look_back" && got.read.span).toEqual({ days, words: span });
    }
  });
  it("reads a span said with its small words, and no time to come", () => {
    for (const [span, days] of [["last 90 days", 90], ["the last 90 days", 90], ["in the last 90 days", 90], ["Over the past 2 weeks", 14], ["for 45 days", null]] as const) {
      const got = read("look_back", lookBack({ span }), `how bad was it ${span}?`);
      if (days === null) expect(code(got)).toBe("OUT_OF_RANGE");
      else expect(got.ok && got.read.name === "look_back" && got.read.span).toEqual({ days, words: span });
    }
    expect(code(read("look_back", lookBack({ span: "the last until May" }), "how bad was the last until May"))).toBe("OUT_OF_RANGE");
    expect(code(read("look_back", lookBack({ span: "the last 90 days" }), "how bad was it"))).toBe("NOT_YOUR_WORDS");
  });
});

describe("the mood", () => {
  it.each([
    "what is the fear and greed index?", "what's the market mood", "market sentiment today", "¿hay miedo en el mercado?", "qual o humor do mercado",
    "quelle est l'humeur du marché ?", "बाज़ार का मूड क्या है", "சந்தையின் மனநிலை என்ன", "ما هو مزاج السوق", "bagaimana sentimen pasar",
  ])("is allowed when the question holds a word for it: %s", (question) => {
    expect(asksMood(question)).toBe(true);
    expect(code(read("mood", {}, question))).toBe("OK");
  });
  it.each(["what can we do with our money", "is XLM safe", "moodle", "feared nothing here", "what is XLM worth"])("is refused otherwise: %s", (question) => {
    expect(asksMood(question)).toBe(false);
    expect(code(read("mood", {}, question))).toBe("NOT_YOUR_WORDS");
  });
  it("is never looked up beside options, whichever came first", () => {
    expect(mayAddCard(["OPTIONS"], "MOOD")).toBe(false);
    expect(mayAddCard(["MOOD"], "OPTIONS")).toBe(false);
    expect(mayAddCard(["DRAFT"], "MOOD")).toBe(false);
    expect(mayAddCard(["MOOD"], "DRAFT")).toBe(false);
    expect(mayAddCard(["OPTIONS", "COIN"], "DRAFT")).toBe(true);
    expect(mayAddCard(["COIN", "LOOK_BACK"], "MOOD")).toBe(true);
    expect(mayAddCard(["MOOD"], "COIN")).toBe(true);
    const question = "what can we do, and what is the mood";
    expect(code(read("mood", {}, question, { have: ["OPTIONS"] }))).toBe("NOT_OFFERED");
    expect(code(read("money_options", { coin: "USDC", days: "NONE", cash: "NONE" }, question, { have: ["MOOD"] }))).toBe("NOT_OFFERED");
  });
});

describe("what the look-ups add to every request", () => {
  it("is at most 2,500 letters, with the answer's CARD block", () => {
    const definitions = cardLookupDefinitions([...CARD_LOOKUPS]);
    expect(definitions.map((d) => d.name)).toEqual([...CARD_LOOKUPS]);
    for (const d of definitions) expect(d.description.length).toBeGreaterThan(20);
    const shape = claudeSchema(answerSchema) as { properties: { blocks: { items: { anyOf: { properties?: { kind?: { const?: string } } }[] } } } };
    const block = shape.properties.blocks.items.anyOf.find((b) => b.properties?.kind?.const === "CARD");
    expect(block).toBeDefined();
    const added = definitions.reduce((sum, d) => sum + JSON.stringify(d).length, 0) + JSON.stringify(block).length;
    expect(added).toBeGreaterThan(500);
    expect(added).toBeLessThanOrEqual(2_500);
  });
});
