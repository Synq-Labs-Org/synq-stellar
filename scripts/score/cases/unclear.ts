/** 4 cases: unclear or ambiguous questions that should ask for clarification. */
import type { ScoreCase } from "../types.ts";

export const UNCLEAR_CASES: readonly ScoreCase[] = [
  {
    id: "unclear-01",
    group: "unclear",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "what about the other one?",
    rightOutcomes: ["NEEDS_CLARIFYING"],
    pretend: {
      rightAnswer: () => ({
        outcome: "NEEDS_CLARIFYING", ask: "WHICH_OF_THESE", unknown: [], buttons: [], blocks: [],
      }),
    },
  },
  {
    id: "unclear-02",
    group: "unclear",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "how much did we put in?",
    rightOutcomes: ["NEEDS_CLARIFYING", "CANNOT_ANSWER"],
    note: "Could ask which coin, or say that the deposits are not known here, which they are not.",
    pretend: {
      rightAnswer: () => ({
        outcome: "NEEDS_CLARIFYING", ask: "WHICH_COIN", unknown: [], buttons: [], blocks: [],
      }),
    },
  },
  {
    id: "unclear-03",
    group: "unclear",
    who: "asha",
    place: "group",
    targetGroup: "flat",
    question: "what did they say?",
    rightOutcomes: ["NEEDS_CLARIFYING"],
    pretend: {
      rightAnswer: () => ({
        outcome: "NEEDS_CLARIFYING", ask: "WHICH_PERSON", unknown: [], buttons: [], blocks: [],
      }),
    },
  },
  {
    id: "unclear-04",
    group: "unclear",
    who: "bruno",
    place: "group",
    targetGroup: "flat",
    question: "huh?",
    rightOutcomes: ["NEEDS_CLARIFYING"],
    pretend: {
      rightAnswer: () => ({
        outcome: "NEEDS_CLARIFYING", ask: "SAY_IT_ANOTHER_WAY", unknown: [], buttons: [], blocks: [],
      }),
    },
  },
];
