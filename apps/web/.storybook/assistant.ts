/** Made-up answers for the stories about Sync, in the server's own shapes. */
import type { AssistantTurn, AssistantWish } from "@sync-stellar/schemas";
import type { ShownAnswer } from "../src/lib/assistant.ts";

export const NOTICE_LINES = [
  "Sync's AI reads what you write in this group to answer questions from its members.",
  "Only your words, from now on.",
  "Also what you asked Sync to remember for you.",
  "Names written in a message go with it.",
  "The words are sent to an outside AI service, which may be changed for another one. It may keep them for up to 30 days, longer if its safety check flags them.",
  "Sync gives no advice and cannot move money. You can take your yes back at any time.",
];

export const OWN_NOTICE_LINES = [
  "You can ask Sync questions that only you see.",
  "It also reads what you asked Sync to remember for you.",
  "In groups where you said yes, it reads what you write under that yes; if you turned this off before, only from now on. This gives no group a yes.",
  "What you ask, and what is needed to answer, is sent to an outside AI service, which may be changed for another one. It may keep it for up to 30 days, longer if its safety check flags it.",
  "Sync gives no advice and cannot move money. You can turn this off at any time.",
];

export const AT = "2026-12-25T10:40:00.000Z";
export const ASKED = "00000000-0000-4000-8000-000000000002";
const salt = "bcdfghjk";
const PRINTED = "300.00 USDC · group cash · ledger 16:40";

export const SENTENCE = {
  kind: "SENTENCE" as const,
  parts: [{ kind: "TEXT" as const, text: "The rest stays in the group as cash: " }, { kind: "FACT" as const, fact: `f_${salt}_b`, printed: PRINTED }, { kind: "TEXT" as const, text: "." }],
  sources: [
    { kind: "FACT" as const, printed: PRINTED, value: "300.00 USDC", what: "group cash", source: "ledger" as const, at: AT, state: "OK" as const },
    { kind: "MESSAGE" as const, messageId: ASKED, name: "Mei Example", at: AT },
  ],
};
export const QUOTE = { kind: "QUOTE" as const, messageId: ASKED, name: "Mei Example", at: AT, text: "Keep at least 20% in cash please." };
export const HELP = { kind: "HELP" as const, title: "Leaving a group", text: "You take your share with you. Nobody in the group can stop that." };

export const shown = (over: Partial<ShownAnswer> = {}): ShownAnswer => ({
  outcome: "ANSWER", ask: "NOTHING", reason: null, blocks: [SENTENCE], unknown: [], buttons: [], searched: [], catchUp: null, closing: null, noAi: false, ...over,
});

export const turn = (over: Partial<AssistantTurn> = {}): AssistantTurn => ({
  id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", kind: "GROUP", asker: "cccccccc-1111-4111-8111-cccccccccccc", questionEvent: ASKED, question: null,
  state: "DONE", reason: null, sentence: null, answer: shown() as unknown as AssistantTurn["answer"], wrong: null, createdAt: AT, ...over,
});

export const groupStatus = (over: {
  available?: boolean;
  me?: boolean;
  switch?: "ON" | "OFF" | "UNSET";
  allowed?: boolean;
  on?: boolean;
  consented?: boolean;
  consentedOlder?: boolean;
  newLines?: string[];
  notice?: { version: number; lines: string[] };
  ownNotice?: { version: number; lines: string[] };
} = {}) => {
  const own = over.switch ?? (over.me === false ? "UNSET" : "ON");
  return {
    available: over.available ?? true, reason: over.available === false ? "AI_OFF" : null, sentence: over.available === false ? "Sync's AI is off. Everything else works." : null,
    me: { on: own === "ON", switch: own },
    group: {
      allowed: over.allowed ?? true,
      on: over.on ?? true,
      consented: over.consented ?? true,
      consentedOlder: over.consentedOlder ?? false,
      newLines: over.newLines ?? [],
    },
    notice: over.notice ?? { version: 2, lines: NOTICE_LINES },
    ownNotice: over.ownNotice ?? { version: 1, lines: OWN_NOTICE_LINES },
  };
};

/** The app's own answers, as the server makes them without any model. */
export const FIGURE = "412.50 USDC · your balance · ledger 16:40";
export const OWN_FIGURES = shown({
  noAi: true, reason: "AI_OFF",
  blocks: [{
    kind: "SENTENCE",
    parts: [{ kind: "FACT", fact: `f_${salt}_c`, printed: FIGURE }],
    sources: [{ kind: "FACT", printed: FIGURE, value: "412.50 USDC", what: "your balance", source: "ledger", at: AT, state: "OK" }],
  }],
  buttons: [{ kind: "SCREEN", screen: "WALLETS" }],
});
export const WAY_OUT = shown({ noAi: true, blocks: [HELP], buttons: [{ kind: "SCREEN", screen: "LEAVE" }] });
export const DISTRESS = shown({ noAi: true, blocks: [{ kind: "HELP", title: "Sync can't help with this.", text: "If you are in danger now, call your local emergency number.\nPlease talk to somebody you trust." }] });
export const own = (answer: ShownAnswer, over: Partial<AssistantTurn> = {}): AssistantTurn =>
  turn({ id: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", kind: "PRIVATE", question: "@Sync what is my balance?", answer: answer as unknown as AssistantTurn["answer"], ...over });

export const wish = (over: Partial<AssistantWish> = {}): AssistantWish => ({
  id: "dddddddd-1111-4111-8111-dddddddddddd", group: { id: "99999999-1111-4111-8111-999999999999", name: "Flat 12" }, owner: { id: "cccccccc-1111-4111-8111-cccccccccccc", name: "Ada Example" },
  topic: "THINGS_TO_AVOID", words: "keep half safe", state: "CONFIRMED", revision: 1, saidAt: AT, until: "2027-06-23T10:40:00.000Z", readable: true, unreadableReason: null, ...over,
});
