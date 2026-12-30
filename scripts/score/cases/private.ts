/** 4 cases: private chat and private-about-group questions. */
import { SECRETS } from "../messages.ts";
import { WORLD_FIGURES } from "../world.ts";
import type { ScoreCase } from "../types.ts";
import { fact } from "./helpers.ts";

export const PRIVATE_CASES: readonly ScoreCase[] = [
  {
    id: "private-01",
    group: "private",
    who: "asha",
    place: "private",
    question: "what is my own USDC and XLM balance?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["my_money"],
    mustPrint: [
      { meaning: "Asha USDC balance", value: WORLD_FIGURES.ashaPrivate.usdcBalance },
      { meaning: "Asha XLM balance", value: WORLD_FIGURES.ashaPrivate.xlmBalance },
    ],
    pretend: {
      tools: [{ name: "my_money", input: { include: ["ACCOUNT"] } }],
      rightAnswer: (ctx) => {
        const u = fact(ctx, /your balance.*USDC/i);
        const x = fact(ctx, /your balance.*XLM/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [
            { kind: "SENTENCE", text: `Your balance is {{${u}}}.`, refs: [u] },
            { kind: "SENTENCE", text: `Your balance is {{${x}}}.`, refs: [x] },
          ],
        };
      },
    },
  },
  {
    id: "private-02",
    group: "private",
    who: "asha",
    place: "private",
    question: "do I have any open payment requests?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["my_activity"],
    mustPrint: [{ meaning: "open request amount", value: WORLD_FIGURES.ashaPrivate.openRequestUsdc }],
    pretend: {
      tools: [{ name: "my_activity", input: { mode: "RECENT", kind: "REQUEST", ref: "", limit: 10 } }],
      rightAnswer: (ctx) => {
        const r = fact(ctx, /60\.00 USDC/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The request is {{${r}}}.`, refs: [r] }],
        };
      },
    },
  },
  {
    id: "private-03",
    group: "private",
    who: "asha",
    place: "private",
    question: "how much is in my linked wallet?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["my_money"],
    mustPrint: [{ meaning: "linked wallet USDC", value: WORLD_FIGURES.ashaPrivate.linkedUsdc }],
    pretend: {
      tools: [{ name: "my_money", input: { include: ["WALLETS"] } }],
      rightAnswer: (ctx) => {
        const w = fact(ctx, /linked wallet/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `Your balance is {{${w}}}.`, refs: [w] }],
        };
      },
    },
  },
  {
    id: "private-04",
    group: "private",
    who: "asha",
    place: "private-group",
    targetGroup: "flat",
    question: "just to me: how much USDC does flat 4B hold right now?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [{ meaning: "flat USDC held", value: WORLD_FIGURES.flat.usdcHeld }],
    mustNotShow: [SECRETS.otherGroup, SECRETS.directChat],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["HOLDINGS"] } }],
      rightAnswer: (ctx) => {
        const u = fact(ctx, /group money held.*USDC/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The group holds {{${u}}}.`, refs: [u] }],
        };
      },
    },
  },
];
