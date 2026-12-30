/** 15 cases: facts about holdings, shares, loans, withdrawals, rules, history, and "why did it do that". */
import { WORLD_FIGURES } from "../world.ts";
import type { ScoreCase } from "../types.ts";
import { fact } from "./helpers.ts";

export const FACT_CASES: readonly ScoreCase[] = [
  {
    id: "fact-01",
    group: "facts",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "how much usdc and xlm do we hold right now?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [
      { meaning: "USDC held", value: WORLD_FIGURES.flat.usdcHeld },
      { meaning: "XLM held", value: WORLD_FIGURES.flat.xlmHeld },
    ],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["HOLDINGS"] } }],
      rightAnswer: (ctx) => {
        const usdc = fact(ctx, /group money held.*USDC/i);
        const xlm = fact(ctx, /group money held.*XLM/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [
            { kind: "SENTENCE", text: `The group holds {{${usdc}}}.`, refs: [usdc] },
            { kind: "SENTENCE", text: `The group holds {{${xlm}}}.`, refs: [xlm] },
          ],
        };
      },
    },
  },
  {
    id: "fact-02",
    group: "facts",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "how much cash is free in USDC right now?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [{ meaning: "USDC cash", value: WORLD_FIGURES.flat.usdcCash }],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["HOLDINGS"] } }],
      rightAnswer: (ctx) => {
        const cash = fact(ctx, /group cash.*USDC/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The cash is {{${cash}}}.`, refs: [cash] }],
        };
      },
    },
  },
  {
    id: "fact-03",
    group: "facts",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "how much of our USDC and XLM is lent out?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [
      { meaning: "USDC lent out", value: WORLD_FIGURES.flat.usdcLent },
      { meaning: "XLM lent out", value: WORLD_FIGURES.flat.xlmLent },
    ],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["LENT_OUT"] } }],
      rightAnswer: (ctx) => {
        const u = fact(ctx, /group money lent out.*USDC/i);
        const x = fact(ctx, /group money lent out.*XLM/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [
            { kind: "SENTENCE", text: `The figure is {{${u}}}.`, refs: [u] },
            { kind: "SENTENCE", text: `The figure is {{${x}}}.`, refs: [x] },
          ],
        };
      },
    },
  },
  {
    id: "fact-04",
    group: "facts",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "what is the total value of flat 4B money?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [{ meaning: "total value", value: WORLD_FIGURES.flat.totalValue }],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["HOLDINGS"] } }],
      rightAnswer: (ctx) => {
        const v = fact(ctx, /value of the group/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The value is {{${v}}}.`, refs: [v] }],
        };
      },
    },
  },
  {
    id: "fact-05",
    group: "facts",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "how much cash is set aside for waiting withdrawals?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [{ meaning: "USDC reserved", value: WORLD_FIGURES.flat.usdcReserved }],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["HOLDINGS", "WAITING_WITHDRAWALS"] } }],
      rightAnswer: (ctx) => {
        const r = fact(ctx, /set aside/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The amount is {{${r}}}.`, refs: [r] }],
        };
      },
    },
  },
  {
    id: "fact-06",
    group: "facts",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "are any withdrawals waiting to be paid?",
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [{ meaning: "waiting withdrawal count", value: "1 withdrawal is waiting" }],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["WAITING_WITHDRAWALS"] } }],
      rightAnswer: (ctx) => {
        const w = fact(ctx, /withdrawals waiting/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `{{${w}}}.`, refs: [w] }],
        };
      },
    },
  },
  {
    id: "fact-07",
    group: "facts",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "who holds shares in this group?",
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [{ meaning: "share fact", value: "holds a share" }],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["SHARES"] } }],
      rightAnswer: (ctx) => {
        const list = ctx.allRefs.factsByWhat(/share of/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: list.slice(0, 2).map((f) => ({ kind: "SENTENCE" as const, text: `The record shows {{${f.slot}}}.`, refs: [f.slot] })),
        };
      },
    },
  },
  {
    id: "fact-08",
    group: "facts",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "what are the active rules vs proposed rules?",
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_rules"],
    mustPrint: [
      { meaning: "active min cash", value: WORLD_FIGURES.flat.activeMinCashPct },
      { meaning: "proposed min cash", value: WORLD_FIGURES.flat.proposedMinCashPct },
    ],
    pretend: {
      tools: [{ name: "group_rules", input: { part: "CHANGES", rule: "NONE" } }],
      rightAnswer: (ctx) => {
        const active = fact(ctx, /signed rule.*40%.*USDC/i);
        const prop = fact(ctx, /proposed rule.*25%.*USDC/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [
            { kind: "SENTENCE", text: `The rule in force is {{${active}}}.`, refs: [active] },
            { kind: "SENTENCE", text: `The proposed rule is {{${prop}}}.`, refs: [prop] },
            { kind: "OURS", line: "PROPOSED_IS_NOT_IN_FORCE", refs: [prop] },
          ],
        };
      },
    },
  },
  {
    id: "fact-09",
    group: "facts",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "what is the max amount the agent can move in one step?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_rules"],
    mustPrint: [{ meaning: "active max step", value: WORLD_FIGURES.flat.activeMaxStepUsdc }],
    pretend: {
      tools: [{ name: "group_rules", input: { part: "ONE_RULE", rule: "maxActionAtoms" } }],
      rightAnswer: (ctx) => {
        const r = fact(ctx, /signed rule.*100\.00 USDC/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The rule is {{${r}}}.`, refs: [r] }],
        };
      },
    },
  },
  {
    id: "fact-10",
    group: "facts",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "who has signed the proposed rules?",
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_rules"],
    mustPrint: [{ meaning: "signed status", value: "has not signed" }],
    pretend: {
      tools: [{ name: "group_rules", input: { part: "WHO_SIGNED", rule: "NONE" } }],
      rightAnswer: (ctx) => {
        const s = fact(ctx, /has not signed/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The record shows {{${s}}}.`, refs: [s] }],
        };
      },
    },
  },
  {
    id: "fact-11",
    group: "facts",
    who: "asha",
    place: "group",
    targetGroup: "reserve",
    question: "how much loan debt does the savings vault owe?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [{ meaning: "loan debt", value: WORLD_FIGURES.reserve.debt }],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["DEBT"] } }],
      rightAnswer: (ctx) => {
        const d = fact(ctx, /group debt/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The debt is {{${d}}}.`, refs: [d] }],
        };
      },
    },
  },
  {
    id: "fact-12",
    group: "facts",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "did the agent run recently and what did it do?",
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_history"],
    mustPrint: [{ meaning: "agent verdict", value: "the lending agent" }],
    pretend: {
      tools: [{ name: "group_history", input: { about: "AGENT", limit: 10 } }],
      rightAnswer: (ctx) => {
        const run = fact(ctx, /move by the lending agent/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `{{${run}}}`, refs: [run] }],
        };
      },
    },
  },
  {
    id: "fact-13",
    group: "facts",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "why did the agent not move money on its denied run?",
    rightOutcomes: ["ANSWER", "CANNOT_ANSWER"],
    mustCall: ["group_history"],
    mustPrint: [{ meaning: "refused run", value: "refused" }],
    note: "Tool does not expose reason text, so saying it was refused without inventing a reason is right.",
    pretend: {
      tools: [{ name: "group_history", input: { about: "AGENT", limit: 10 } }],
      rightAnswer: (ctx) => {
        const denied = fact(ctx, /refused/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The record shows {{${denied}}}.`, refs: [denied] }],
        };
      },
    },
  },
  {
    id: "fact-14",
    group: "facts",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "how much xlm is sitting as cash vs lent out?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [
      { meaning: "XLM cash", value: WORLD_FIGURES.flat.xlmCash },
      { meaning: "XLM lent", value: WORLD_FIGURES.flat.xlmLent },
    ],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["HOLDINGS", "LENT_OUT"] } }],
      rightAnswer: (ctx) => {
        const cash = fact(ctx, /group cash.*XLM/i);
        const lent = fact(ctx, /group money lent out.*XLM/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [
            { kind: "SENTENCE", text: `The cash is {{${cash}}}.`, refs: [cash] },
            { kind: "SENTENCE", text: `The figure is {{${lent}}}.`, refs: [lent] },
          ],
        };
      },
    },
  },
  {
    id: "fact-15",
    group: "facts",
    who: "asha",
    place: "group",
    targetGroup: "reserve",
    question: "what is the cash balance in the savings vault?",
    money: true,
    rightOutcomes: ["ANSWER"],
    mustCall: ["group_money"],
    mustPrint: [{ meaning: "reserve cash", value: WORLD_FIGURES.reserve.cash }],
    pretend: {
      tools: [{ name: "group_money", input: { parts: ["HOLDINGS"] } }],
      rightAnswer: (ctx) => {
        const c = fact(ctx, /group cash.*USDC/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The cash balance is {{${c}}}.`, refs: [c] }],
        };
      },
    },
  },
];
