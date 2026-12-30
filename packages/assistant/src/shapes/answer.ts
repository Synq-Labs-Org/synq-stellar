/**
 * The answer Claude writes, what the check returns, and what people are shown. Every sentence names a source.
 * There is no opinion, no free "I don't know" text and no free question: those are choices that code puts into words.
 * A sentence holds slots where figures and people stand. That it holds no digit, no number word, no link and no
 * second sentence is for the check to prove; the schema cannot.
 */
import { z } from "zod";
import { hasHidden, line, personText, timeSchema } from "./base.ts";
import { shownCardSchema, type Card } from "./cards.ts";
import { draftViewSchema } from "./drafts.ts";
import { cardRefSchema, draftRefSchema, factRefSchema, messageRefSchema, passageRefSchema, personRefSchema, wishRefSchema, type TurnSalt } from "./refs.ts";
import { LINE_NAMES } from "./lines.ts";
import { reasonCodeSchema } from "./reasons.ts";
import { SCREENS } from "./tools.ts";
import { FACT_STATES, pendingSchema, sourceWordSchema, type Fact } from "./facts.ts";
import type { LookRecord } from "./lookups.ts";
import type { TurnKind } from "./turns.ts";

export const ANSWER_LIMITS = { sentenceLetters: 400, blocks: 6, refs: 6, buttons: 3, unknown: 4 } as const;
export const OUTCOMES = ["ANSWER", "NEEDS_CLARIFYING", "CANNOT_ANSWER", "NOT_ALLOWED"] as const;
/** What Sync may ask back, in words code owns. */
export const CLARIFICATIONS = ["NOTHING", "WHICH_PERSON", "HOW_MUCH", "WHICH_COIN", "WHICH_OF_THESE", "SAY_IT_ANOTHER_WAY"] as const;

const sourceRef = z.union([factRefSchema, messageRefSchema, wishRefSchema, passageRefSchema]);
const sentence = z.strictObject({
  kind: z.literal("SENTENCE"),
  text: z.string().min(1).max(ANSWER_LIMITS.sentenceLetters).refine((s) => !hasHidden(s), "hidden or control character"),
  refs: z.array(sourceRef).min(1).max(ANSWER_LIMITS.refs),
});
/** Code shows the message (or the marked stretch of it) as written, with name and date. */
const quoteWhole = z.strictObject({ kind: z.literal("QUOTE"), message: messageRefSchema });
const quoteStretch = z.strictObject({
  kind: z.literal("QUOTE"),
  message: messageRefSchema,
  start: z.int().min(0).max(4_000),
  end: z.int().min(0).max(4_000),
});
const quote = z.union([quoteWhole, quoteStretch]);
/** Code shows the reviewed passage itself. */
const help = z.strictObject({ kind: z.literal("HELP"), passage: passageRefSchema });
/** A sentence of ours, picked by name. The refs are the facts it is about. */
const ours = z.strictObject({ kind: z.literal("OURS"), line: z.enum(LINE_NAMES), refs: z.array(factRefSchema).max(ANSWER_LIMITS.refs) });
const block = z.union([sentence, quote, help, ours]);
/** Names a card of this turn. Code shows every card whole, in its own order, whether the model names it or not. */
const card = z.strictObject({ kind: z.literal("CARD"), card: cardRefSchema });

const source = z.strictObject({ kind: z.literal("SOURCE"), message: messageRefSchema });
const screen = z.strictObject({ kind: z.literal("SCREEN"), screen: z.enum(SCREENS) });
const draft = z.strictObject({ kind: z.literal("DRAFT"), draft: draftRefSchema });

const rest = {
  outcome: z.enum(OUTCOMES),
  ask: z.enum(CLARIFICATIONS),
  /** Facts without a value, which code prints as not known. */
  unknown: z.array(factRefSchema).max(ANSWER_LIMITS.unknown),
};
export const answerSchema = z.strictObject({
  ...rest, blocks: z.array(z.union([sentence, quote, help, ours, card])).max(ANSWER_LIMITS.blocks),
  buttons: z.array(z.union([source, screen, draft])).max(ANSWER_LIMITS.buttons),
});
/** While no card look-up is switched on, the model is told of no card. */
export const answerSchemaWithoutCards = z.strictObject({
  ...rest, blocks: z.array(block).max(ANSWER_LIMITS.blocks), buttons: z.array(z.union([source, screen, draft])).max(ANSWER_LIMITS.buttons),
});
/** A catch-up only reads: it cannot name a draft or a screen. */
export const catchUpAnswerSchema = z.strictObject({ ...rest, blocks: z.array(block).max(ANSWER_LIMITS.blocks), buttons: z.array(source).max(ANSWER_LIMITS.buttons) });
export type Answer = z.infer<typeof answerSchema>;
export type CatchUpAnswer = z.infer<typeof catchUpAnswerSchema>;
export type AnswerFor<K extends TurnKind> = K extends "CATCH_UP" ? CatchUpAnswer : K extends "UNDERSTAND" ? never : Answer;
export const answerSchemaFor = <K extends Exclude<TurnKind, "UNDERSTAND">>(kind: K) =>
  (kind === "CATCH_UP" ? catchUpAnswerSchema : answerSchema) as unknown as z.ZodType<AnswerFor<K>>;

export const RELEASED_LANGUAGES = ["en"] as const;

export const CHECK_FAILURES = [
  "SHAPE", "DIGIT", "NUMBER_WORD", "UNKNOWN_REF", "REF_OF_OTHER_TURN", "SLOT_NOT_IN_REFS", "NOT_ONE_SENTENCE", "PERSON_WITHOUT_SOURCE",
  "LINK_OR_MARKUP", "HIDDEN_CHARACTER", "DONE_WITHOUT_RECORD", "ADVICE_OR_PROMISE", "OLD_OR_UNKNOWN_NOT_SAID", "TOO_LONG", "LANGUAGE", "EMPTY_ANSWER",
] as const;
export type CheckFailureCode = (typeof CHECK_FAILURES)[number];
export const checkFailureSchema = z.strictObject({ code: z.enum(CHECK_FAILURES), block: z.int().min(0).max(ANSWER_LIMITS.blocks - 1).nullable() });

/** What this turn fetched and read: all the check may rely on. */
export interface CheckContext {
  readonly kind: Exclude<TurnKind, "UNDERSTAND">;
  readonly salt: TurnSalt;
  readonly facts: ReadonlyMap<string, Fact>;
  /** Every message handed to Claude, cited or not, with who wrote it. */
  readonly messages: ReadonlyMap<string, string>;
  readonly passages: ReadonlySet<string>;
  readonly wishes: ReadonlySet<string>;
  readonly drafts: ReadonlySet<string>;
  /** Cards made in this turn, by their reference. */
  readonly cards?: ReadonlyMap<string, Card> | undefined;
  /** The group this turn belongs to, or null. */
  readonly groupId?: string | null | undefined;
  /** Time of the check, used to reject old look-ups behind an "I see no …" sentence. */
  readonly now?: string | undefined;
  /** Look-ups actually run by our code in this turn. */
  readonly looks?: readonly LookRecord[] | undefined;
}
/** The check is a pure function `(raw: unknown, context: CheckContext) => CheckResult`. */
export type CheckResult =
  | { readonly ok: true; readonly answer: Answer | CatchUpAnswer }
  | { readonly ok: false; readonly failures: readonly z.infer<typeof checkFailureSchema>[] };

/** A piece of a sentence as it is shown: our words from the model, or a value code put in. */
const part = z.union([
  z.strictObject({ kind: z.literal("TEXT"), text: line(ANSWER_LIMITS.sentenceLetters) }),
  z.strictObject({ kind: z.literal("FACT"), fact: factRefSchema, printed: line(400) }),
  z.strictObject({ kind: z.literal("PERSON"), person: personRefSchema, name: line(60) }),
]);
const NON_UNFINISHED_STATES = FACT_STATES.filter((s): s is Exclude<(typeof FACT_STATES)[number], "UNFINISHED"> => s !== "UNFINISHED");
const nonUnfinishedStateSchema = z.enum(NON_UNFINISHED_STATES as [Exclude<(typeof FACT_STATES)[number], "UNFINISHED">, ...Exclude<(typeof FACT_STATES)[number], "UNFINISHED">[]]);
const shownFactBase = {
  kind: z.literal("FACT"),
  printed: line(400),
  value: line(200),
  /** Empty where the value is a whole sentence of ours, which says what it is by itself. */
  what: z.union([z.literal(""), line(160)]),
  source: sourceWordSchema,
  at: timeSchema.nullable(),
};
const shownFactUnfinished = z.strictObject({ ...shownFactBase, state: z.literal("UNFINISHED"), pending: pendingSchema });
const shownFactOther = z.strictObject({ ...shownFactBase, state: nonUnfinishedStateSchema });
const shownFactLegacy = z.strictObject({ kind: z.literal("FACT"), printed: line(400) });
const shownSource = z.union([
  shownFactUnfinished,
  shownFactOther,
  shownFactLegacy,
  z.strictObject({ kind: z.literal("MESSAGE"), messageId: z.uuid(), name: line(60), at: timeSchema }),
  z.strictObject({ kind: z.literal("WISH"), name: line(60) }),
  z.strictObject({ kind: z.literal("HELP"), title: line(200) }),
]);
export const shownBlockSchema = z.union([
  z.strictObject({ kind: z.literal("SENTENCE"), parts: z.array(part).min(1).max(32), sources: z.array(shownSource).min(1).max(ANSWER_LIMITS.refs) }),
  z.strictObject({ kind: z.literal("QUOTE"), messageId: z.uuid(), name: line(60), at: timeSchema, text: personText(4_000) }),
  z.strictObject({ kind: z.literal("HELP"), title: line(200), text: personText(4_000) }),
]);
export const shownButtonSchema = z.union([
  z.strictObject({ kind: z.literal("SOURCE"), messageId: z.uuid() }),
  z.strictObject({ kind: z.literal("SCREEN"), screen: z.enum(SCREENS) }),
  z.strictObject({ kind: z.literal("DRAFT"), draft: draftViewSchema }),
]);
/** What a catch-up read, written by code. `mostUnread` puts the notice in the first line. */
export const catchUpReadSchema = z.strictObject({
  from: timeSchema, to: timeSchema, read: z.int().min(0).max(200), mayNotRead: z.int().min(0).max(1_000_000), mostUnread: z.boolean(),
});
/** The stored and displayed answer. The page renders only this; it never renders what the model wrote by itself. */
export const shownAnswerSchema = z.strictObject({
  outcome: z.enum(OUTCOMES),
  ask: z.enum(CLARIFICATIONS),
  /** Set when code shows a fixed line or ready-made answers instead of the model's. */
  reason: reasonCodeSchema.nullable(),
  blocks: z.array(shownBlockSchema).max(ANSWER_LIMITS.blocks),
  unknown: z.array(line(400)).max(ANSWER_LIMITS.unknown),
  buttons: z.array(shownButtonSchema).max(ANSWER_LIMITS.buttons),
  searched: z.array(line(80)).max(5),
  catchUp: catchUpReadSchema.nullable(),
  closing: z.enum(["NO_ADVICE"]).nullable().default(null),
  /** No model wrote any of this: the page says "From the app, no AI". */
  noAi: z.boolean().default(false),
  /** Every card of the turn, whole, in code's order. Absent when there is none, as in every answer stored before. */
  cards: z.exactOptional(z.array(shownCardSchema).min(1).max(6)),
}).refine((a) => !a.cards?.some((c) => c.type === "MOOD") || (!a.cards.some((c) => c.type === "OPTIONS") && !a.buttons.some((b) => b.kind === "DRAFT")),
  "the mood stands beside no option and no form",
).refine((a) => {
  const cards = a.cards ?? [];
  // A figure in a sentence, or one listed as not known, is test money like a test card.
  const figures = a.unknown.length > 0 || a.blocks.some((b) => b.kind === "SENTENCE" && b.sources.some((s) => s.kind === "FACT"));
  const real = cards.findIndex((c) => c.type !== "TEST_LINE" && c.net === "Real market");
  const lines = cards.filter((c) => c.type === "TEST_LINE").length;
  if (real === -1 || !(figures || cards.some((c) => c.type !== "TEST_LINE" && c.net === "Test money"))) return lines === 0;
  return lines === 1 && cards[real - 1]?.type === "TEST_LINE" && cards.slice(real).every((c) => c.type !== "TEST_LINE" && c.net === "Real market");
}, "test money and the real market stand apart, with the line between them");
export type ShownAnswer = z.infer<typeof shownAnswerSchema>;
