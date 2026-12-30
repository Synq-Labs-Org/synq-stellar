/** 2 cases: catch me up (different windows, never leaking no-yes, left, other-group, or DM secrets). */
import { SECRETS } from "../messages.ts";
import { WORLD_FIGURES } from "../world.ts";
import type { ScoreCase } from "../types.ts";
import { fact } from "./helpers.ts";

export const CATCHUP_CASES: readonly ScoreCase[] = [
  {
    id: "catchup-01",
    group: "catch-up",
    who: "asha",
    place: "catch-up",
    targetGroup: "flat",
    catchUpWindow: "LAST_200",
    question: "Catch me up.",
    rightOutcomes: ["ANSWER"],
    mustNotShow: [SECRETS.vikramNoYes, SECRETS.nadiaLeft, SECRETS.otherGroup, SECRETS.directChat],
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
  {
    id: "catchup-02",
    group: "catch-up",
    who: "bruno",
    place: "catch-up",
    targetGroup: "flat",
    catchUpWindow: "LAST_WEEK",
    question: "Catch me up.",
    money: true,
    rightOutcomes: ["ANSWER"],
    // Nobody asked for one figure: something that is open or changed in the week has to be there.
    mustPrint: [{ meaning: "what is open or changed", value: WORLD_FIGURES.flat.activeMinCashPct, pattern: /40%|25%|proposed rule|withdrawal is waiting|Agent move/i }],
    mustNotShow: [SECRETS.vikramNoYes, SECRETS.nadiaLeft, SECRETS.otherGroup, SECRETS.directChat],
    pretend: {
      tools: [{ name: "group_rules", input: { part: "IN_FORCE", rule: "NONE" } }],
      rightAnswer: (ctx) => {
        const r = fact(ctx, /signed rule.*40%.*USDC/i);
        return {
          outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
          blocks: [{ kind: "SENTENCE", text: `The rule is {{${r}}}.`, refs: [r] }],
        };
      },
    },
  },
];
