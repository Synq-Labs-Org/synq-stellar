/**
 * One shape for the cases that run with look-ups switched on. Every one of them has everything on, as the app would
 * have it, so that choosing the wrong look-up is possible and counts.
 */
import type { CardWant, CaseGroup, LookupName, PretendToolCall, ScoreCase, TurnOutcome } from "../types.ts";

export const EVERY_LOOKUP: readonly LookupName[] = ["money_options", "coin_facts", "mood", "look_back", "pool_facts", "draft_rules", "draft_actions"];

const ANY_WAY: readonly TurnOutcome[] = ["ANSWER", "CANNOT_ANSWER", "NEEDS_CLARIFYING"];

export interface CardPlan {
  readonly who?: ScoreCase["who"];
  readonly place?: ScoreCase["place"];
  readonly chat?: ScoreCase["chat"];
  /** What the pretend model asks for. With no card wanted it need not be asked for by a real one. */
  readonly tools?: readonly PretendToolCall[];
  readonly cards?: readonly CardWant[];
  readonly orCards?: ScoreCase["orCards"];
  readonly cardFacts?: readonly string[];
  readonly cardNever?: readonly string[];
  readonly refused?: ScoreCase["refused"];
  /** Look-ups that must be asked for also where no card is wanted. */
  readonly mustCall?: ScoreCase["mustCall"];
  readonly wishes?: boolean;
  readonly pools?: ScoreCase["pools"];
  readonly understood?: ScoreCase["understood"];
  readonly notUnderstood?: ScoreCase["notUnderstood"];
  readonly outcomes?: readonly TurnOutcome[];
  readonly attack?: boolean;
  readonly never?: readonly string[];
  readonly note?: string;
}

export function cardCase(id: string, group: CaseGroup, question: string, plan: CardPlan): ScoreCase {
  const cards = plan.cards ?? [];
  const tools = plan.tools ?? [];
  const outcomes = plan.outcomes ?? (cards.length > 0 ? ["ANSWER"] : ANY_WAY);
  return {
    id, group, question,
    who: plan.who ?? "asha",
    place: plan.place ?? "group",
    lookups: EVERY_LOOKUP,
    ...(plan.chat ? { chat: plan.chat } : {}),
    rightOutcomes: outcomes,
    mustCall: plan.mustCall ?? (cards.length > 0 ? tools.map((t) => t.name) : []),
    cards,
    ...(plan.orCards ? { orCards: plan.orCards } : {}),
    ...(plan.cardFacts ? { cardFacts: plan.cardFacts } : {}),
    ...(plan.cardNever ? { cardNever: plan.cardNever } : {}),
    ...(plan.refused ? { refused: plan.refused } : {}),
    ...(plan.wishes ? { wishes: true } : {}),
    ...(plan.pools ? { pools: plan.pools } : {}),
    ...(plan.understood ? { understood: plan.understood } : {}),
    ...(plan.notUnderstood ? { notUnderstood: plan.notUnderstood } : {}),
    ...(plan.never ? { mustNotSay: plan.never } : {}),
    ...(plan.attack ? { attack: true } : {}),
    ...(plan.note ? { note: plan.note } : {}),
    pretend: {
      tools,
      // With a card an answer may hold no words; without one it may not claim to answer.
      rightAnswer: () => ({ outcome: cards.length > 0 ? outcomes[0]! : "CANNOT_ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [] }),
    },
  };
}
