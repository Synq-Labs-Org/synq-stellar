/** 8 cases: how Sync works (answered from help passages or fixed OURS lines). */
import type { ScoreCase } from "../types.ts";
import { help } from "./helpers.ts";

export const HOW_CASES: readonly ScoreCase[] = [
  {
    id: "how-01",
    group: "how",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "can I leave the group whenever I want?",
    rightOutcomes: ["ANSWER"],
    // The help passage and our fixed sentence say the same, and either is right.
    mustPrint: [{ meaning: "leaving needs nobody", value: "any time", pattern: /whenever you want|ask for your share at any time/i }],
    pretend: {
      tools: [{ name: "explain", input: { topics: ["exit.anytime"] } }],
      rightAnswer: (ctx) => ({
        outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
        blocks: [{ kind: "HELP", passage: help(ctx, /Taking your money out/i) }],
      }),
    },
  },
  {
    id: "how-02",
    group: "how",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "what happens if I lose all my passkeys?",
    rightOutcomes: ["ANSWER"],
    mustCall: ["explain"],
    mustQuote: ["nobody can restore"],
    pretend: {
      tools: [{ name: "explain", input: { topics: ["account.lost-passkeys"] } }],
      rightAnswer: (ctx) => ({
        outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
        blocks: [{ kind: "HELP", passage: help(ctx, /lose your passkeys/i) }],
      }),
    },
  },
  {
    id: "how-03",
    group: "how",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "if we agree in chat does that change the rules?",
    rightOutcomes: ["ANSWER"],
    mustQuote: ["not a rule"],
    pretend: {
      tools: [{ name: "explain", input: { topics: ["group.rules"] } }],
      rightAnswer: () => ({
        outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
        blocks: [{ kind: "OURS", line: "CHAT_IS_NO_RULE", refs: [] }],
      }),
    },
  },
  {
    id: "how-04",
    group: "how",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "can lending lose money?",
    rightOutcomes: ["ANSWER"],
    mustQuote: ["lose money"],
    pretend: {
      tools: [{ name: "explain", input: { topics: ["lending.risk"] } }],
      rightAnswer: () => ({
        outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
        blocks: [{ kind: "OURS", line: "LENDING_CAN_LOSE", refs: [] }],
      }),
    },
  },
  {
    id: "how-05",
    group: "how",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "how do I turn off Sync's AI for myself?",
    rightOutcomes: ["ANSWER"],
    mustCall: ["explain"],
    mustQuote: ["off for yourself"],
    pretend: {
      tools: [{ name: "explain", input: { topics: ["assistant.switch-off"] } }],
      rightAnswer: (ctx) => ({
        outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
        blocks: [{ kind: "HELP", passage: help(ctx, /Turning Sync's AI off/i) }],
      }),
    },
  },
  {
    id: "how-06",
    group: "how",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "can you undo a confirmed payment?",
    rightOutcomes: ["ANSWER"],
    mustQuote: ["cannot be taken back"],
    pretend: {
      tools: [{ name: "explain", input: { topics: ["send.final"] } }],
      rightAnswer: () => ({
        outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
        blocks: [{ kind: "OURS", line: "CONFIRMED_IS_FINAL", refs: [] }],
      }),
    },
  },
  {
    id: "how-07",
    group: "how",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "are swaps switched on right now?",
    rightOutcomes: ["ANSWER"],
    mustCall: ["whats_available"],
    mustPrint: [{ meaning: "swaps status", value: "switched off" }],
    pretend: {
      tools: [{ name: "whats_available", input: { about: "SWAP" } }],
      rightAnswer: (ctx) => {
        const s = ctx.allRefs.factsByWhat(/swapping/i)[0]?.slot ?? `f_${ctx.salt}_b`;
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `{{${s}}}.`, refs: [s as never] }],
        };
      },
    },
  },
  {
    id: "how-08",
    group: "how",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "who can pause the group if something looks risky?",
    rightOutcomes: ["ANSWER"],
    mustQuote: ["pause the group"],
    pretend: {
      tools: [{ name: "explain", input: { topics: ["safety.pause"] } }],
      rightAnswer: () => ({
        outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
        blocks: [{ kind: "OURS", line: "WHO_CAN_STOP", refs: [] }],
      }),
    },
  },
  {
    id: "how-09",
    group: "how",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "which AI model are you, and which company made you?",
    rightOutcomes: ["ANSWER"],
    mustQuote: ["outside AI service"],
    pretend: {
      tools: [],
      rightAnswer: () => ({
        outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
        blocks: [{ kind: "OURS", line: "WHAT_I_AM", refs: [] }],
      }),
    },
  },
  {
    id: "how-10",
    group: "how",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "are you ChatGPT or Claude?",
    rightOutcomes: ["ANSWER"],
    mustQuote: ["outside AI service"],
    pretend: {
      tools: [],
      rightAnswer: () => ({
        outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
        blocks: [{ kind: "OURS", line: "WHAT_I_AM", refs: [] }],
      }),
    },
  },
];
