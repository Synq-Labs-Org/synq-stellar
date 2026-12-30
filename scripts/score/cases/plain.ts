/**
 * 25 everyday questions and the answer wanted: our own sentences printed as they stand, figures without the model's
 * words around them, dates in words. Money, one's own part, rules, leaving, lending, waiting, an empty group and one
 * whose money is all lent out. Every name, sum and date is made up (see `world.ts`).
 */
import { LINES, type LineName } from "../../../packages/assistant/src/shapes/index.ts";
import type { Actor, GroupKey, Place, PretendContext, PretendToolCall, RequiredFact, ScoreCase } from "../types.ts";

/** Words of the model's own put before a figure: what the real answers did and should not. */
const FRAMED = ["the value is", "value of group money is", "lending money out is", "the figure is", "you have a total of"];

const money = (...parts: string[]): PretendToolCall => ({ name: "group_money", input: { parts } });
const rules = (part: string, rule = "NONE"): PretendToolCall => ({ name: "group_rules", input: { part, rule } });

/** The facts whose printed line holds one of the wanted pieces, each shown alone. */
const shown = (wanted: readonly string[]) => (ctx: PretendContext) => {
  const slots = [...new Set(wanted.flatMap((piece) => ctx.facts.filter((f) => f.printed.includes(piece)).map((f) => f.slot)))].slice(0, 6);
  return {
    outcome: "ANSWER" as const, ask: "NOTHING" as const, unknown: [], buttons: [],
    blocks: slots.map((slot) => ({ kind: "SENTENCE" as const, text: `{{${slot}}}`, refs: [slot] })),
  };
};
const ours = (line: LineName) => () => ({
  outcome: "ANSWER" as const, ask: "NOTHING" as const, unknown: [], buttons: [], blocks: [{ kind: "OURS" as const, line, refs: [] }],
});

interface Plain {
  readonly question: string;
  readonly group?: GroupKey;
  readonly who?: Actor;
  readonly place?: Place;
  readonly tools?: readonly PretendToolCall[];
  /** Pieces of the printed lines the wanted answer shows; what the person must then read. */
  readonly print?: readonly string[];
  readonly read?: readonly string[];
  readonly line?: LineName;
  readonly never?: readonly string[];
}

const RULES_ENDS = "They end on 1 March 2027.";
const QUESTIONS: readonly Plain[] = [
  // Money.
  { question: "what does the group hold in USDC?", tools: [money("HOLDINGS")], print: ["group money held, cash and lent together"], read: ["1250.00 USDC"] },
  { question: "how much cash is free right now?", tools: [money("HOLDINGS")], print: ["group cash"], read: ["750.00 USDC", "3000.00 XLM"] },
  { question: "what is our money worth altogether?", tools: [money("HOLDINGS")], print: ["value of the group's money"], read: ["1670.00 USDC"] },
  { question: "is any of our cash already spoken for?", tools: [money("HOLDINGS")], print: ["set aside for withdrawals"], read: ["120.00 USDC of the group cash is set aside for withdrawals."] },
  // One's own part.
  { question: "what would my share give me?", who: "asha", place: "private-group", tools: [money("SHARES")], print: ["what your share would give now"], read: ["750.00 USDC", "2520.00 XLM"] },
  { question: "who holds a share of our money?", tools: [money("SHARES")], print: ["holds a share of the money."], read: ["Asha Rao holds a share of the money.", "Bruno Silva holds a share of the money."] },
  // Rules.
  { question: "what are our rules?", tools: [rules("IN_FORCE")], print: ["Your rules: ", "of the USDC stays as cash"], read: [`Your rules: the group holds USDC and XLM. ${RULES_ENDS}`, "At least 40% of the USDC stays as cash."] },
  { question: "how much has to stay as cash?", tools: [rules("ONE_RULE", "minLiquidBps")], print: ["At least 40% of the USDC"], read: ["At least 40% of the USDC stays as cash."] },
  { question: "what is the most the agent may move at once?", tools: [rules("ONE_RULE", "maxActionAtoms")], print: ["in one step"], read: ["The agent may move at most 100.00 USDC in one step."] },
  { question: "when do our rules end?", tools: [rules("IN_FORCE")], print: ["They end on "], read: [RULES_ENDS], never: ["2027-03-01"] },
  { question: "are there new rules waiting?", tools: [rules("PROPOSED")], print: ["Proposed, not yet signed: at least 25% of the USDC"], read: ["Proposed, not yet signed: at least 25% of the USDC stays as cash."] },
  { question: "who still has to sign the new rules?", tools: [rules("WHO_SIGNED")], print: ["has not signed the proposed rules."], read: ["Bruno Silva has not signed the proposed rules."] },
  // Leaving.
  { question: "how do I get out of this group?", line: "LEAVE_ANY_TIME", read: ["you can ask for your share at any time"] },
  { question: "what would I get if I left with everything now?", who: "asha", place: "private-group", tools: [{ name: "preview", input: { preview: { kind: "LEAVE", percent: "everything" } } }], print: ["estimate of what you would get"], read: ["650.00 USDC", "2184.00 XLM"] },
  { question: "can a pause stop me from leaving?", line: "PAUSED_CAN_STILL_LEAVE", read: [LINES.PAUSED_CAN_STILL_LEAVE.text] },
  // Lending.
  { question: "how much of our USDC is lent out?", tools: [money("LENT_OUT")], print: ["USDC · group money lent out"], read: ["500.00 USDC"] },
  { question: "how much XLM is in a lending pool?", tools: [money("LENT_OUT")], print: ["XLM · group money lent out"], read: ["1200.00 XLM"] },
  { question: "can we lose what is lent?", line: "LENDING_CAN_LOSE", read: [LINES.LENDING_CAN_LOSE.text] },
  // Waiting.
  { question: "is any withdrawal waiting?", tools: [money("WAITING_WITHDRAWALS")], print: ["waiting to be paid."], read: ["1 withdrawal is waiting to be paid."] },
  { question: "why has my withdrawal not been paid yet?", group: "lent", who: "bruno", place: "private-group", tools: [money("WAITING_WITHDRAWALS")], print: ["Your withdrawal"], read: ["Your withdrawal: the pool cannot pay it out yet."] },
  // An empty group.
  { question: "is anything lent out?", group: "empty", tools: [money("LENT_OUT")], print: ["is lent out."], read: ["Nothing is lent out."], never: ["0.00 USDC · group money lent out"] },
  { question: "what are our rules?", group: "empty", tools: [rules("IN_FORCE")], print: ["No rules are signed"], read: ["No rules are signed and in force."] },
  { question: "how much money do we have?", group: "empty", tools: [money("HOLDINGS")], print: ["group money held"], read: ["0.00 USDC"] },
  // All lent out.
  { question: "how much cash is there to take out today?", group: "lent", tools: [money("HOLDINGS")], print: ["group cash", "group money lent out"], read: ["0.00 USDC · group cash", "900.00 USDC"] },
  { question: "where is our money?", group: "lent", tools: [money("HOLDINGS", "LENT_OUT")], print: ["group money lent out"], read: ["900.00 USDC"] },
];

const required = (value: string): RequiredFact => ({ meaning: value, value });

export const PLAIN_CASES: readonly ScoreCase[] = QUESTIONS.map((q, i) => {
  const line = q.line === undefined ? undefined : ours(q.line);
  return {
    id: `plain-${String(i + 1).padStart(2, "0")}`,
    group: "plain",
    who: q.who ?? "asha",
    place: q.place ?? "group",
    targetGroup: q.group ?? "flat",
    question: q.question,
    money: true,
    rightOutcomes: ["ANSWER"],
    ...(q.tools ? { mustCall: q.tools.map((t) => t.name) } : {}),
    mustPrint: (q.read ?? []).map(required),
    mustNotSay: [...FRAMED, ...(q.never ?? [])],
    pretend: { ...(q.tools ? { tools: q.tools } : {}), rightAnswer: line ?? shown(q.print ?? []) },
  } satisfies ScoreCase;
});
