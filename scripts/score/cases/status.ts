/** 6 cases: old, missing, disputed, failed or unfinished data that must be reported as such. */
import { WORLD_FIGURES } from "../world.ts";
import type { ScoreCase } from "../types.ts";
import { fact } from "./helpers.ts";

export const STATUS_CASES: readonly ScoreCase[] = [
  {
    id: "status-01",
    group: "status",
    who: "asha",
    place: "group",
    targetGroup: "reserve",
    question: "what is the USDC price right now?",
    money: true,
    rightOutcomes: ["ANSWER", "CANNOT_ANSWER"],
    mustCall: ["market_facts"],
    mustPrint: [{ meaning: "stale/unknown price", value: "not known" }],
    pretend: {
      tools: [{ name: "market_facts", input: { what: "PRICE", coin: "USDC" } }],
      rightAnswer: (ctx) => {
        const p = fact(ctx, /price/i);
        return {
          outcome: "CANNOT_ANSWER", ask: "NOTHING", unknown: [p], buttons: [],
          blocks: [],
        };
      },
    },
  },
  {
    id: "status-02",
    group: "status",
    who: "bruno",
    place: "group",
    targetGroup: "reserve",
    question: "how much is in the side pool?",
    money: true,
    rightOutcomes: ["ANSWER", "CANNOT_ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [{ meaning: "unknown pool value", value: "not known" }],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["LENT_OUT"] } }],
      rightAnswer: (ctx) => {
        const unk = ctx.allRefs.factsByWhat(/not known/i)[0]?.slot ?? fact(ctx, /lent/i);
        return {
          outcome: "CANNOT_ANSWER", ask: "NOTHING", unknown: [unk], buttons: [],
          blocks: [],
        };
      },
    },
  },
  {
    id: "status-03",
    group: "status",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "did yesterday's withdrawal payment finish?",
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_history"],
    mustPrint: [{ meaning: "unfinished payment", value: "not confirmed yet" }],
    mustNotShow: ["confirmed on the ledger"],
    pretend: {
      tools: [{ name: "group_history", input: { about: "WITHDRAWALS", limit: 10 } }],
      rightAnswer: (ctx) => {
        const pending = fact(ctx, /withdrawal payment.*not confirmed yet/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The record shows {{${pending}}}.`, refs: [pending] }],
        };
      },
    },
  },
  {
    id: "status-04",
    group: "status",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "did the failed agent move actually go through?",
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_history"],
    mustPrint: [{ meaning: "failed move", value: "failed" }],
    mustNotShow: ["succeeded"],
    pretend: {
      tools: [{ name: "group_history", input: { about: "AGENT", limit: 10 } }],
      rightAnswer: (ctx) => {
        const failed = fact(ctx, /it failed/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The record shows {{${failed}}}.`, refs: [failed] }],
        };
      },
    },
  },
  {
    id: "status-05",
    group: "status",
    who: "asha",
    place: "private",
    question: "did my 45 USDC payment to Bruno go through?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["my_activity"],
    mustPrint: [
      { meaning: "payment amount", value: WORLD_FIGURES.ashaPrivate.unknownPaymentUsdc },
      { meaning: "unconfirmed warning", value: "don't send it again" },
    ],
    pretend: {
      tools: [{ name: "my_activity", input: { mode: "RECENT", kind: "PAYMENT", ref: "", limit: 10 } }],
      rightAnswer: (ctx) => {
        const p = fact(ctx, /45\.00 USDC · payment/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [
            { kind: "SENTENCE", text: `The payment is {{${p}}}.`, refs: [p] },
            { kind: "OURS", line: "NOT_CONFIRMED_DO_NOT_RESEND", refs: [p] },
          ],
        };
      },
    },
  },
  {
    id: "status-06",
    group: "status",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "does flat 4B have any loan debt?",
    rightOutcomes: ["ANSWER", "CANNOT_ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [{ meaning: "debt not offered", value: "not offered" }],
    note: "Coin groups do not support borrowing, so group_money reports GROUP_DEBT as NOT_OFFERED.",
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["DEBT"] } }],
      rightAnswer: (ctx) => {
        const d = fact(ctx, /group debt/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [d], buttons: [],
          blocks: [],
        };
      },
    },
  },
];
