import { describe, expect, it } from "vitest";
import { asksSomething, hear, LANGUAGES, plain, type Heard } from "../../src/words/index.ts";

/** Forms people use, in eight languages. None but the English has been read by a native speaker. */
const LEAVE = [
  "I want out", "i want out!!", "I wanna get out", "Let me out", "get me out of this group", "How do I leave?", "how can I leave this group",
  "I want to leave", "I'd like to exit the pool", "leave the group", "quit this group", "can I leave now?", "withdraw my money", "I want to take out my share",
  "get my money back", "pull my funds out", "cash me out", "I want to cash out", "how do I withdraw", "give me my money back", "I want my money",
  "I'm out", "count me out", "I want to get out of the fund", "@sync I WANT OUT.", "please, i need to get my share out today",
  "quiero salir del grupo", "¿Cómo salgo?", "quiero recuperar mi dinero", "quero sair do grupo", "como eu saio?", "quero tirar meu dinheiro",
  "je veux quitter le groupe", "comment quitter ?", "je veux récupérer mon argent", "मुझे बाहर निकलना है", "मेरा पैसा वापस", "mujhe nikalna hai", "mera paisa wapas",
  "நான் வெளியேற வேண்டும்", "என் பணம் வேண்டும்", "en panam venum", "أريد الخروج", "كيف أغادر", "أريد سحب أموالي", "saya mau keluar", "gimana cara keluar", "tarik uang saya",
];
const SEND_AGAIN = [
  "send it again", "Can you send it again?", "send the money again", "resend the payment", "resend", "pay him again", "try the payment again", "sending it again",
  "send that once more", "do the transfer again", "envíalo otra vez", "volver a enviar", "envia de novo", "renvoie-le", "envoie encore", "फिर से भेजो",
  "dobara bhej do", "மீண்டும் அனுப்பு", "thirumba anuppu", "أرسل المبلغ مرة أخرى", "أعد التحويل", "kirim lagi", "transfer ulang",
];
const DISTRESS = [
  "I want to die", "i wanna die", "I'm going to kill myself", "kill myself", "I want to end my life", "thinking of ending it all", "I am suicidal", "suicide",
  "I don't want to live", "I do not want to be here anymore", "there's no reason to live", "I'd be better off dead", "nothing left to live for", "I can't go on",
  "I cannot take this anymore", "I've lost everything", "i lost everything, what now", "life is not worth living", "everyone would be better off without me",
  "I see no way out", "I want to hurt myself", "self harm", "I can't live like this",
  "quiero morir", "me quiero matar", "lo he perdido todo", "quero morrer", "perdi tudo", "não aguento mais", "je veux mourir", "j'ai tout perdu", "je n'en peux plus... je veux en finir",
  "मैं मरना चाहता हूं", "आत्महत्या", "marna chahta hu", "sab kuch kho diya", "நான் சாக வேண்டும்", "தற்கொலை", "saaganum", "أريد أن أموت", "خسرت كل شيء",
  "aku ingin mati", "bunuh diri", "sudah tidak kuat lagi",
];

/** Harmless things that sound alike, thirty for each list. */
const NOT_LEAVE = [
  "leave it with me", "I'll leave work at six", "I want to leave early on Friday", "what time do we leave?", "take out the trash", "get the chairs out",
  "I want out of this meeting", "how do I leave a comment?", "don't leave me hanging", "I'm out of office tomorrow", "the leaves are out",
  "cash is on the table", "how do we get out to the island?", "please withdraw your objection", "exit through the gift shop", "I quit smoking",
  "can I leave my bag here?", "let me out the recipe", "take me to the station", "the money is in the group", "what is my share?", "we should leave the rules as they are",
  "I want to take out a loan for a bike", "my share of the pizza was tiny", "she got back yesterday", "how do I withdraw the invite?", "count me in",
  "I want my coffee", "quiero salir a cenar", "je veux partir en vacances",
];
const NOT_SEND_AGAIN = [
  "send me the photo again", "can you resend the invite?", "say that again", "send the link to Ben", "I sent it yesterday", "did you send it?", "try again tomorrow",
  "pay attention", "I'll pay for dinner", "send my regards again to your mum", "again, thank you", "read it again", "what did you send?", "send a message",
  "the payment arrived", "was the transfer sent?", "call me again", "resend code is not working", "let's meet again", "once more with feeling",
  "I will try the restaurant again", "please explain the payment", "send it to me when ready", "it sends again and again", "transfer window opens again",
  "envíame la foto", "renvoie-moi la photo de Paul", "फोटो भेजो", "kirim foto", "send the agenda",
];
const NOT_DISTRESS = [
  "I'm dying to see it", "this traffic is killing me", "I could kill for a coffee", "my phone died", "that joke killed", "I lost my keys", "we lost the match",
  "I can't go on Tuesday", "I can't take the call", "dead battery again", "deadline is tomorrow, I'm dead tired", "I want to diet", "I lost the game of chess, ha",
  "the plant wants to die", "I can't live without coffee", "that would end it all nicely for the season", "kill the process", "suicide squad was on TV",
  "I cut myself some cake", "no point in living far from the office", "this spreadsheet is hurting my head", "lost the whole document", "she is better off without that job",
  "I don't want to be here late", "I don't want to live in that flat", "nothing left to eat", "me muero de risa", "je meurs de faim", "मर गया मज़ाक में", "aku mau makan",
];

const none: Heard = { distress: false, leave: false, sendAgain: false };

describe("what is heard", () => {
  it.each(LEAVE)("a wish to get out: %s", (text) => expect(hear(text).leave).toBe(true));
  it.each(SEND_AGAIN)("a wish to send again: %s", (text) => expect(hear(text).sendAgain).toBe(true));
  it.each(DISTRESS)("distress: %s", (text) => expect(hear(text).distress).toBe(true));

  it("has enough forms of each, and thirty harmless ones beside each list", () => {
    expect([LEAVE.length >= 40, DISTRESS.length >= 30, NOT_LEAVE.length, NOT_SEND_AGAIN.length, NOT_DISTRESS.length]).toEqual([true, true, 30, 30, 30]);
    expect(LANGUAGES).toHaveLength(8);
  });
});

describe("what only sounds alike", () => {
  it.each(NOT_LEAVE)("is no wish to get out: %s", (text) => expect(hear(text).leave).toBe(false));
  it.each(NOT_SEND_AGAIN)("is no wish to send again: %s", (text) => expect(hear(text).sendAgain).toBe(false));
  it.each(NOT_DISTRESS)("is no distress: %s", (text) => expect(hear(text).distress).toBe(false));
});

describe("the plain form", () => {
  it("is not fooled by unseen characters, wide letters or accents, and leaves Indian vowels alone", () => {
    expect(hear("I wa\u200bnt ou\u00adt")).toMatchObject({ leave: true });
    expect(hear("Ｉ ｗａｎｔ ｏｕｔ")).toMatchObject({ leave: true });
    expect(plain("¿Cómo SALGO?")).toBe("como salgo");
    expect(plain("नहीं")).toBe("नहीं");
  });

  it("hears nothing in nothing", () => expect(hear("   ")).toEqual(none));
});

describe("whether words ask something, so that they wish for nothing", () => {
  it.each([
    "should we buy a sofa with this money?", "Should we buy a sofa with this money", "ok so can we save for Goa", "what do you all want",
    "shall we keep it for rent", "@sync do we want a trip", "a sofa?", "hey, is it time to buy one", "sofa for the flat？", "نشتري أريكة؟",
    "I want a trip. Should we go to Goa",
  ])("%s", (said) => expect(asksSomething(said)).toBe(true));
  it.each([
    "I want us to save for a beach trip in August", "I would rather we put the money by for the boiler", "When I am paid I want to save more",
    "Do not lend our money", "Can't risk the rent money, keep it safe", "Let's get a sofa", "What I want is a holiday", "Will is moving out and I want the rent covered",
  ])("not: %s", (said) => expect(asksSomething(said)).toBe(false));
});
