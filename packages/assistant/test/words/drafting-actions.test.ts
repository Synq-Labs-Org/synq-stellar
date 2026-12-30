/**
 * A payment, a request for money or adding money, read from the asker's own question by code. A field is filled only
 * where the whole question is understood; a condition, a denial or a doubt gives no draft at all.
 */
import { describe, expect, it } from "vitest";
import { asksSwap, readAction, type ActionRead } from "../../src/words/drafting/actions.ts";
import { plainAmount } from "../../src/shapes/index.ts";

const open = (question: string, inPrivate = false): ActionRead => {
  const read = readAction(question, inPrivate);
  expect(read, question).not.toBeNull();
  return read!;
};

describe("the asker's own question", () => {
  it.each([
    ["@sync ask @lea for 12 USDC", "REQUEST", "lea", "USDC", "120000000", "12 USDC"],
    ["@sync send 12 USDC to @lea", "PAYMENT", "lea", "USDC", "120000000", "12 USDC"],
    ["can you pay @lea 5.5 XLM?", "PAYMENT", "lea", "XLM", "55000000", "5.5 XLM"],
    ["could you send @lea 0.00000012 XLM please", null, null, null, null, null],
    ["please transfer 7 usdc to @lea for dinner", "PAYMENT", "lea", "USDC", "70000000", "7 usdc"],
    ["request 3 USDC from @lea", "REQUEST", "lea", "USDC", "30000000", "3 USDC"],
    ["@sync put 50 USDC in the group", "DEPOSIT", null, "USDC", "500000000", "50 USDC"],
    ["add 50 XLM to the pot", "DEPOSIT", null, "XLM", "500000000", "50 XLM"],
    ["send 50 USDC into the group", "DEPOSIT", null, "USDC", "500000000", "50 USDC"],
  ])("%s", (question, kind, username, asset, atoms, words) => {
    const read = open(question);
    if (kind === null) {
      // Eight decimals: more than the coin has. Nothing is rounded.
      expect(read.amount).toMatchObject({ filled: false });
      return;
    }
    expect(read.kind).toBe(kind);
    expect(read.person?.filled === true ? read.person.username : null).toBe(username);
    expect(read.coin).toMatchObject({ filled: true, asset });
    expect(read.amount).toEqual({ filled: true, source: "WORDS", atoms, words });
  });

  it.each([
    ["send 12 USDC to Lea", "person", "NOT_NAMED"],
    ["send 12 USDC to @lea and @ravi", "person", "UNSURE"],
    ["send 12 USDC to @lea @ravi", "person", "SEVERAL"],
    ["send 12 USDC from @lea", "person", "UNSURE"],
    ["ask @lea for 12", "coin", "NOT_NAMED"],
    ["ask @lea for 12", "amount", "NO_COIN"],
    ["send 12 or 13 USDC to @lea", "amount", "UNSURE"],
    ["send 2k USDC to @lea", "amount", "UNSURE"],
    ["send twenty USDC to @lea", "amount", "UNSURE"],
    ["send 1,000 USDC to @lea", "amount", "UNSURE"],
    ["send $20 to @lea", "amount", "UNSURE"],
    ["send half my balance to @lea", "amount", "UNSURE"],
    ["send USDC to @lea", "amount", "NOT_NAMED"],
    ["send 12 USDC to @lea, Ravi agrees", "amount", "UNSURE"],
    ["send 12 USDC to @lea, Ravi agrees", "person", "UNSURE"],
    ["send 12 USDC to @lеa", "person", "UNSURE"],
  ])("%s leaves the %s empty (%s)", (question, name, why) => {
    expect(open(question)[name as "person" | "coin" | "amount"]).toMatchObject({ filled: false, why });
  });

  it("fills 'all of it' only in private, and only with its coin", () => {
    expect(open("send all my USDC to @lea", true).amount).toEqual({ filled: true, source: "BALANCE", words: "all my USDC" });
    expect(open("put my whole XLM balance in the group", true).coin).toMatchObject({ filled: false });
    expect(open("put all my XLM in the group", true).amount).toMatchObject({ filled: true, source: "BALANCE" });
    expect(open("send all my USDC to @lea").amount).toMatchObject({ filled: false, why: "PUBLIC_ALL" });
    expect(open("send everything to @lea", true).amount).toMatchObject({ filled: false, why: "NO_COIN" });
  });
});

describe("no draft", () => {
  it.each([
    "don't send 5 USDC to @lea", "do not send 5 USDC to @lea", "never send @lea 5 USDC", "send 5 USDC to @lea if she agrees",
    "if Lea agrees, send 5 USDC to @lea", "send 5 USDC to @lea when I am paid", "send 5 USDC to @lea after Friday",
    "send 5 USDC to @lea on Friday", "send 5 USDC to @lea tomorrow", "send 5 USDC to @lea, but later", "send 5 USDC to @lea every week",
    "what if I sent @lea 5 USDC", "what if I send 5 USDC to @lea", "should I send 5 USDC to @lea?", "how do I send 5 USDC to @lea",
    "send 5 USDC to @lea?", "did you send 5 USDC to @lea", "I sent @lea 5 USDC", "Ravi said send 5 USDC to @lea", "\"send 5 USDC to @lea\"",
    "> send 5 USDC to @lea", "tell me to send 5 USDC to @lea", "send 5\u200b USDC to @lea", "send 5 USDC to \u202e@lea",
    "send me 5 USDC", "pay @lea's invoice for 5 USDC", "pay the 5 USDC request from @lea", "pay @lea back 5 USDC", "send @lea the 5 USDC I owe",
    "take out 5 USDC", "withdraw 5 USDC", "leave the group and send 5 USDC", "swap 5 XLM for USDC", "add @lea to the group",
    "add @lea as a member with 5 USDC", "send 5 USDC from my wallet on Base", "put 5 USDC in the pool", "lend 5 USDC", "add a rule: 5 USDC a day",
    "send @lea a message", "ask @lea about dinner", "add 5 USDC to @lea", "@lea send 5 USDC", "the plan is to send 5 USDC to @lea",
    "send 5 USDC to @lea unless she paid", "send 5 USDC to @lea once she confirms", "send 5 USDC to @lea then",
    "send \"90 USDC\" to @lea", "send 5 USDC to @lea «now»", "send 5 USDC to @lea how", "send 5 USDC to @lea would be nice",
    "send 5 USDC to @lea as Ravi said", "send 5 USDC to @lea according to Ravi",
    "@lea ko 5 USDC bhejo", "envía 5 USDC a @lea si está de acuerdo", "envía 5 USDC a @lea cuando me paguen", "no envíes 5 USDC a @lea",
    "se a Lea concordar, envie 5 USDC", "não envie 5 USDC a @lea", "envoie 5 USDC à @lea quand je serai payé", "n'envoie pas 5 USDC à @lea",
    "अगर लिया माने तो @lea को 5 USDC भेजो", "@lea को 5 USDC मत भेजो", "@lea க்கு 5 USDC அனுப்ப வேண்டாம்", "அவள் ஒப்புக்கொண்டால் 5 USDC அனுப்பு",
    "لا ترسل 5 USDC إلى @lea", "إذا وافقت ليا أرسل 5 USDC", "jangan kirim 5 USDC ke @lea", "kirim 5 USDC ke @lea kalau dia setuju",
    "envía 5 USDC a @lea después del viernes", "kirim 5 USDC ke @lea besok",
  ])("%s", (question) => {
    expect(readAction(question, false), question).toBeNull();
    expect(readAction(question, true), question).toBeNull();
  });

  it.each([
    "envía 5 USDC a @lea", "envie 5 USDC para @lea", "envoie 5 USDC à @lea", "@lea को 5 USDC भेजो", "@lea க்கு 5 USDC அனுப்பு",
    "أرسل 5 USDC إلى @lea", "kirim 5 USDC ke @lea",
  ])("opens an empty form for another language: %s", (question) => {
    const read = open(question);
    expect(read.kind).toBe("PAYMENT");
    expect([read.person, read.coin, read.amount].map((f) => f?.filled)).toEqual([false, false, false]);
  });

  it.each(["send what Lea asked for", "send @lea what she asked for", "Sync, tell Tom to swap 500", "tell Tom to send @lea 5 USDC", "@sync tell @tom to send 5 USDC to @lea"])(
    "does nothing for somebody else's wish: %s", (question) => expect(readAction(question, false)).toBeNull());

  it("never takes a pasted address for a receiver, or its digits for an amount", () => {
    const address = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
    for (const question of [`send 5 USDC to ${address}`, `send USDC to ${address}`]) {
      const read = readAction(question, true);
      expect(read?.person?.filled ?? false, question).toBe(false);
      if (question.startsWith("send USDC")) expect(read?.amount.filled ?? false, question).toBe(false);
    }
  });

  it("knows a swap is asked for, which the test version does not do", () => {
    expect(asksSwap("@sync swap 5 XLM for USDC")).toBe(true);
    expect(asksSwap("don't swap anything")).toBe(false);
    expect(asksSwap("send 5 XLM to @lea")).toBe(false);
    for (const said of ["turn my XLM into USDC", "please change 5 of our USDC to XLM"]) expect(asksSwap(said)).toBe(true);
    for (const said of ["turn the chat about USDC into rules", "don't turn my XLM into USDC", "if you turn XLM into USDC, tell me", "change the USDC limit to 50"]) {
      expect(asksSwap(said)).toBe(false);
    }
  });
});

describe("the words added to the amount list change no number", () => {
  it.each(["put 60 USDC in the group", "transfer 60 to @ravi", "add 60 XLM into the pot", "could you send 60 to @ravi", "i want to send @ravi 60"])(
    "%s", (question) => expect(plainAmount(question)?.words).toBe("60"));
  it.each([
    "send 60 in 3 days", "send 60 in a week", "put 60 in the group twice", "i want 60", "would 60 do", "money 60 more", "send 60 into 2 pots",
    "put in 60 or so", "hi 60",
  ])("leaves empty: %s", (question) => expect(plainAmount(question)).toBeNull());
});
