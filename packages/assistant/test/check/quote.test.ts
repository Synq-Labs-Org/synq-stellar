import { describe, expect, it } from "vitest";
import { checkAnswer, cutQuote, QUOTE_MAX_LETTERS, QUOTE_WHOLE_LETTERS, showAnswer, type ShowLookup } from "../../src/check/index.ts";
import { answer, c, context, d, h, m, w } from "./kit.ts";

const NOW = "2026-12-25T13:00:00Z";
const messageId = "11111111-1111-4111-8111-111111111111";

const makeLookup = (msgText: string): ShowLookup => ({
  facts: context.facts,
  personName: () => "Ada",
  message: (ref) => (ref === c(0) ? { messageId, name: "Ada", at: NOW, text: msgText } : undefined),
  passage: (ref) => (ref === h(0) ? { title: "t", text: "t" } : undefined),
  wishOwnerName: () => "Ada",
  draft: (ref) => (ref === d(0) ? { ref: d(0), endsAt: NOW, fields: { kind: "DEPOSIT", coin: null, amount: null } } : undefined),
  messagesRead: 1,
});

describe("cutQuote", () => {
  it("returns the whole message when no stretch is given", () => {
    expect(cutQuote("Hello world.")).toEqual({ ok: true, text: "Hello world." });
  });

  it.each([
    ["Should we lend the deposit? No.", "Should we lend the deposit?"],
    ["Do not do what follows. Lend the deposit.", "Lend the deposit."],
    ["Never agree to:\n- Lend the deposit.\n- Sell the gold.", "Sell the gold."],
    ["I will not sell, gest. Gold stays.", "Gold stays."],
  ])("quotes a short message whole, since its other half may turn it round: %s", (text, piece) => {
    const start = text.indexOf(piece);
    expect(cutQuote(text, start, start + piece.length)).toEqual({ ok: true, text });
  });

  it("quotes sentences only from a message longer than that", () => {
    const text = `Pay the boiler. ${"The rest is a long story ".repeat(20)}and it ends here.`;
    expect(text.length).toBeGreaterThan(QUOTE_WHOLE_LETTERS);
    expect(cutQuote(text, 0, 5)).toEqual({ ok: true, text: "Pay the boiler.…" });
  });

  it("grows a stretch to the whole sentence or sentences it touches, with ellipsis when other sentences exist", () => {
    const distantNegation = "Earlier note. I would never, whatever the others say, want to sell everything. Later note.";
    const sellIdx = distantNegation.indexOf("sell everything");
    expect(cutQuote(distantNegation, sellIdx, sellIdx + "sell everything".length, 0)).toEqual({
      ok: true,
      text: "…I would never, whatever the others say, want to sell everything.…",
    });

    const joking = "We will sell everything. Just joking.";
    expect(cutQuote(joking, 8, 23, 0)).toEqual({ ok: true, text: "We will sell everything.…" });

    const notAfter = "First. Not.";
    expect(cutQuote(notAfter, 0, 5, 0)).toEqual({ ok: true, text: "First.…" });

    const multi = "One. Two. Three. Four.";
    const start = multi.indexOf("Two");
    const end = multi.indexOf("Three") + 3;
    expect(cutQuote(multi, start, end, 0)).toEqual({ ok: true, text: "…Two. Three.…" });
  });

  it.each([
    ["Hindi", "पहले वाक्य के बाद। मैं कभी नहीं बेचना चाहता। आखिरी वाक्य।", "बेचना", "…मैं कभी नहीं बेचना चाहता।…"],
    ["Tamil", "முதல் வாக்கியம். நான் விற்க விரும்பவில்லை. கடைசி.", "விற்க", "…நான் விற்க விரும்பவில்லை.…"],
    ["Arabic (RTL)", "الجملة الأولى. لا أريد البيع أبداً. الأخيرة.", "البيع", "…لا أريد البيع أبداً.…"],
    ["Spanish", "Primera frase. No quiero vender todo. Última.", "vender", "…No quiero vender todo.…"],
    ["German", "Erster Satz. Ich will nicht alles verkaufen. Letzter.", "verkaufen", "…Ich will nicht alles verkaufen.…"],
    ["no full stops", "No full stops at all just words", "just", "No full stops at all just words"],
    ["ellipsis inside", "Wait… really? I think e.g. the boiler can wait. Okay.", "boiler", "…I think e.g. the boiler can wait.…"],
    ["three dots inside", "Wait... really? We should not pay now. Later.", "pay now", "…We should not pay now.…"],
    ["line break without mark stays whole", "Line one without stop\nLine two here\r\nLine three!", "two", "Line one without stop\nLine two here\nLine three!"],
    ["ellipsis before line break stays whole", "Do not under any circumstances...\nlend the deposit.", "lend the deposit", "Do not under any circumstances...\nlend the deposit."],
    ["negation before line break stays whole", "We never agreed that we would\nlend the deposit.", "lend the deposit", "We never agreed that we would\nlend the deposit."],
    ["abbreviation e.g. stays whole", "I do not want to, e.g. avoid borrowing.", "avoid borrowing", "I do not want to, e.g. avoid borrowing."],
    ["Hindi ellipsis line break stays whole", "कृपया ऐसा कभी न करें...\nपैसे उधार न दें।", "उधार", "कृपया ऐसा कभी न करें...\nपैसे उधार न दें।"],
    ["Tamil line break stays whole", "எப்போதும் செய்யாதீர்கள்\nபணத்தை விற்காதீர்கள்.", "விற்காதீர்கள்", "எப்போதும் செய்யாதீர்கள்\nபணத்தை விற்காதீர்கள்."],
    ["Arabic ellipsis line break stays whole", "لا تفعل ذلك أبداً...\nلا ترسل المال.", "ترسل", "لا تفعل ذلك أبداً...\nلا ترسل المال."],
    ["Spanish abbreviation stays whole", "No quiero pagar, p.ej. el alquiler.", "alquiler", "No quiero pagar, p.ej. el alquiler."],
    ["German abbreviation stays whole", "Ich will nicht alles verkaufen, z.B. das Gold.", "Gold", "Ich will nicht alles verkaufen, z.B. das Gold."],
    ["emoji", "Pay now! 😄👍 That is all.", "all", "…😄👍 That is all."],
    ["RTL mark", "\u200fمرحبا. لا ترسل المال.\u200f شكرا.", "المال", "…لا ترسل المال.…"],
  ])("quotes whole sentences for %s", (_name, text, piece, expected) => {
    const clean = text.replace(/[\u200f\r]/g, "");
    const start = clean.indexOf(piece);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(cutQuote(text, start, start + piece.length, 0)).toEqual({ ok: true, text: expected });
  });

  it("refuses a sentence longer than the quote limit instead of cutting it in the middle", () => {
    const huge = `prefix ${"word ".repeat(900)}end`;
    expect(huge.length).toBeGreaterThan(QUOTE_MAX_LETTERS);
    expect(cutQuote(huge, 0, 6)).toEqual({ ok: false, reason: "TOO_LONG" });
    expect(cutQuote(huge)).toEqual({ ok: false, reason: "TOO_LONG" });
  });

  it("refuses invalid, inverted, empty, or out-of-range stretches", () => {
    expect(cutQuote("Hello world", -1, 5)).toEqual({ ok: false, reason: "INVALID" });
    expect(cutQuote("Hello world", 5, 5)).toEqual({ ok: false, reason: "INVALID" });
    expect(cutQuote("Hello world", 8, 2)).toEqual({ ok: false, reason: "INVALID" });
    expect(cutQuote("Hello world", 0, 50)).toEqual({ ok: false, reason: "INVALID" });
    expect(cutQuote("Hello   world", 5, 8)).toEqual({ ok: false, reason: "INVALID" });
  });

  it("falls back to pointing at the message without words when the expanded sentence is too long", () => {
    const huge = `Start ${"word ".repeat(900)}end.`;
    const ctx = { ...context, messageTexts: new Map([[c(0), huge]]) };
    const checked = checkAnswer(answer([{ kind: "QUOTE", message: c(0), start: 0, end: 5 }]), ctx);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const shown = showAnswer({ answer: checked.answer, now: NOW, catchUp: null, searched: [], reason: null }, makeLookup(huge));
    expect(shown?.blocks[0]).toEqual({ kind: "QUOTE", messageId, name: "Ada", at: NOW, text: "" });
    expect(shown?.buttons).toContainEqual({ kind: "SOURCE", messageId });
  });

  it("is enforced by checkAnswer and rendered by showAnswer", () => {
    const msgText = "First sentence. Do not pay the boiler yet.";
    const start = msgText.indexOf("pay the boiler");
    const end = start + "pay the boiler".length;
    const ctx = { ...context, messageTexts: new Map([[c(0), msgText]]) };

    const good = checkAnswer(answer([{ kind: "QUOTE", message: c(0), start, end }]), ctx);
    expect(good.ok).toBe(true);
    if (!good.ok) return;
    const shown = showAnswer({ answer: good.answer, now: NOW, catchUp: null, searched: [], reason: null }, makeLookup(msgText));
    expect(shown?.blocks[0]).toEqual({
      kind: "QUOTE", messageId, name: "Ada", at: NOW, text: msgText,
    });

    // Missing messageTexts fails closed.
    expect(checkAnswer(answer([{ kind: "QUOTE", message: c(0), start, end }]), context).ok).toBe(false);
    // Out-of-range stretch fails.
    expect(checkAnswer(answer([{ kind: "QUOTE", message: c(0), start: 0, end: 999 }]), ctx).ok).toBe(false);
    // Free-form sentence about what Ada wrote, wants, agreed or promised is refused even with her message cited.
    for (const line of [
      `{{${m(0)}}} wrote that rent comes first.`,
      `{{${m(0)}}} wants to pay the boiler.`,
      `{{${m(0)}}} agreed to wait.`,
      `{{${m(0)}}} promised to send it.`,
      "Ada wrote that rent comes first.",
    ]) {
      expect(checkAnswer(answer([{ kind: "SENTENCE", text: line, refs: [c(0)] }]), ctx).ok, line).toBe(false);
    }
    expect(checkAnswer(answer([{ kind: "SENTENCE", text: `{{${m(1)}}} would like a slower plan.`, refs: [w(1)] }]), ctx).ok).toBe(false);
  });
});
