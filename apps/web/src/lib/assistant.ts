/**
 * What the page asks of Sync's AI, and the only reading of what comes back. These routes exist only where the AI is on,
 * so nothing here is called unless the server says so. Everything that returns is data: an answer is shown only when
 * the whole of it is understood.
 */
import { createContext } from "react";
import { z } from "zod";
import {
  assistantAskedSchema, assistantDoneSchema, assistantMemoryNewsSchema, assistantNewsSchema, assistantStatusSchema, assistantTurnsSchema,
  assistantMarkDoneSchema, assistantMarkFillSchema, assistantMarksSchema, assistantUnderstoodSchema,
  assistantWishDoneSchema, assistantWishesSchema, normalizeUsername, USERNAME_PATTERN, type AssistantMarks, type AssistantTurn, type AssistantUnderstood,
} from "@sync-stellar/schemas";
import { ApiFailure, failureOf, limited, sessionLost } from "./api.ts";

/* The shown answer. A copy of `shownAnswerSchema` in @sync-stellar/assistant/shapes, which the page does not depend on;
   `test/assistant-shape.test.ts` runs the same answers through both and fails when they differ. */

const HIDDEN = /[\p{Cc}\p{Cs}\u200b\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/u;
const line = (max: number) => z.string().min(1).max(max).refine((s) => !HIDDEN.test(s));
const personText = (max: number) => z.string().max(max).refine((s) => !HIDDEN.test(s.replace(/[\n\r\t]/g, "")));
const time = z.iso.datetime();
const ref = (letter: string) => z.string().regex(new RegExp(`^${letter}_[bcdfghjklmnpqrstvwxz]{8}_[bcdfghjklmnpqrstvwxz]{1,4}$`));
const I128_MAX = (1n << 127n) - 1n;
const atoms = z.string().regex(/^(0|[1-9][0-9]{0,38})$/).refine((s) => !/^[0-9]{1,39}$/.test(s) || BigInt(s) <= I128_MAX);

export const REASON_CODES = [
  "AI_OFF", "OWN_SWITCH_OFF", "GROUP_OFF", "GROUP_NOT_ALLOWED", "NOT_TAKEN", "TOO_MANY_OPEN", "QUESTION_TOO_LONG", "EXPIRED", "INTERRUPTED", "STOPPED",
  "TIMED_OUT", "TURN_LIMIT", "BUDGET_PERSON", "BUDGET_GROUP", "BUDGET_ALL", "BUDGET_MONTH", "BUDGET_NEW_ACCOUNTS", "CONTEXT_FAILED",
  "MODEL_BUSY", "MODEL_LOST", "MODEL_LIMIT", "MODEL_REFUSED", "CUT_OFF", "ANSWER_REFUSED", "LANGUAGE", "SOURCE_GONE", "CAGE_UNAVAILABLE",
  "WORKER_FAILED", "REQUEST_REFUSED", "TOOL_UNKNOWN", "TOOL_INPUT", "NOT_FOUND", "NOT_OFFERED", "SWITCHED_OFF", "NOT_SET_UP",
  "READ_UNAVAILABLE", "NOTHING_SAID", "NOT_YOUR_WORDS", "PERSON_UNCLEAR", "OUT_OF_RANGE", "DRAFT_LIMIT", "CHANGED",
] as const;
export const SCREENS = [
  "SEND", "REQUEST", "SWAP", "RECEIVE", "PAYMENT", "RECEIPT", "WALLETS", "GROUP_MONEY", "GROUP_RULES", "GROUP_ACTIVITY",
  "GROUP_MEMBERS", "GROUP_STRATEGIES", "ADD_MONEY", "LEAVE", "HELD_SHARES", "PAUSE", "STOP_AGENT", "STOP_RECURRING", "REPAY",
  "PEOPLE", "ACCOUNT", "SECURITY", "NEW_GROUP", "BUSINESS", "SERVICES",
] as const;
export type Screen = (typeof SCREENS)[number];

const DRAFT_RULES = [
  "objective", "horizonDays", "minLiquidBps", "maxPoolExposureBps", "maxActionAtoms", "maxTurnoverAtoms", "turnoverPeriodSeconds",
  "maxCostAtoms", "borrowingAllowed", "debtCapAtoms", "minHealthBps", "oracleMaxAgeSeconds", "oracleMaxDeviationBps", "maxExitDays",
] as const;
const span = z.strictObject({ start: z.int().min(0).max(4_000), end: z.int().min(1).max(4_000) });
const asker = z.strictObject({ from: z.literal("ASKER"), span });
const ledger = z.strictObject({ from: z.literal("LEDGER"), fact: ref("f"), ledger: z.int().positive().max(0xffff_ffff).nullable(), readAt: time });
const filled = <T extends z.ZodType>(value: T) => z.strictObject({ value, origin: z.union([asker, ledger]) }).nullable();
const fromAsker = <T extends z.ZodType>(value: T) => z.strictObject({ value, origin: asker }).nullable();
const coin = filled(z.enum(["USDC", "XLM"]));
const amount = filled(atoms.refine((s) => s !== "0"));
const person = fromAsker(z.string().regex(USERNAME_PATTERN));
const note = fromAsker(line(280));
const count = fromAsker(z.int().min(1).max(3_650));
/** A draft is checked like the rest and never shown: the forms it would fill are not connected yet. */
const draftView = z.strictObject({
  ref: ref("d"),
  endsAt: time,
  fields: z.union([
    z.strictObject({ kind: z.literal("PAYMENT"), to: person, coin, amount, note }),
    z.strictObject({ kind: z.literal("REQUEST"), from: person, coin, amount, note }),
    z.strictObject({ kind: z.literal("DEPOSIT"), coin, amount }),
    z.strictObject({ kind: z.literal("SWAP"), sell: coin, amount }),
    z.strictObject({ kind: z.literal("RECURRING"), amountEach: amount, everyDays: count, times: count }),
    z.strictObject({
      kind: z.literal("RULES"),
      changes: z.array(z.strictObject({ rule: z.enum(DRAFT_RULES), origin: z.strictObject({ from: z.literal("MESSAGE"), message: ref("c"), span }), words: line(280) })).min(1).max(8),
    }),
  ]).refine((d) => {
    const named = d as { coin?: unknown; sell?: unknown; amount?: unknown; amountEach?: unknown };
    return !("coin" in d || "sell" in d || "amountEach" in d) || "amountEach" in d || named.amount === null || ("coin" in d ? named.coin : named.sell) !== null;
  }),
});

export const SOURCE_WORDS = ["ledger", "Sync records", "signed rules", "price feed", "your message", "worked out"] as const;
export const FACT_STATES = ["OK", "STALE", "UNFINISHED", "UNKNOWN", "DISPUTED", "NOT_OFFERED", "SWITCHED_OFF", "NOT_ALLOWED", "NOT_READ"] as const;
export type FactState = (typeof FACT_STATES)[number];
export const PENDING_LABELS = {
  SIGNATURE: "waiting for your signature · not finished",
  NOT_SENT: "signed, not sent · not finished",
  UNCONFIRMED: "sent, not confirmed · don't send it again",
  MAY_STILL_HAPPEN: "ended, but may still happen · don't send it again",
  NOT_CONFIRMED: "not confirmed yet · not finished",
  OUTCOME_UNKNOWN: "outcome not known · not finished",
  NOT_PAID: "not paid yet · not finished",
  NOT_ON_LEDGER: "prepared, not on the ledger · not finished",
  NOT_ARRIVED: "not arrived · not finished",
  NEEDS_A_LOOK: "needs a look · not finished",
  OPEN: "not finished",
  PLANNED: "planned only · not done",
  CHECKED_ONLY: "passed the checks, which is not proof it happened · not done",
  NOTHING_DONE: "nothing was done · not done",
  REFUSED: "refused · not done",
  FAILED: "it failed · not done",
  RAN_OUT: "it ran out of time · not done",
  CANCELLED: "cancelled · not done",
  NOT_PAID_OUT: "ended without a payment · not done",
} as const;
export type PendingKey = keyof typeof PENDING_LABELS;
export const PENDING_KEYS = Object.keys(PENDING_LABELS) as [PendingKey, ...PendingKey[]];
/** A figure that is not a finished thing ends in one of these, written by the server. It must never look finished. */
export const PENDING_ENDINGS = Object.values(PENDING_LABELS);

const part = z.union([
  z.strictObject({ kind: z.literal("TEXT"), text: line(400) }),
  z.strictObject({ kind: z.literal("FACT"), fact: ref("f"), printed: line(400) }),
  z.strictObject({ kind: z.literal("PERSON"), person: ref("m"), name: line(60) }),
]);
const NON_UNFINISHED_STATES = FACT_STATES.filter((s): s is Exclude<FactState, "UNFINISHED"> => s !== "UNFINISHED");
const factSourceBase = {
  kind: z.literal("FACT"),
  printed: line(400),
  value: line(200),
  what: z.union([z.literal(""), line(160)]),
  source: z.enum(SOURCE_WORDS),
  at: time.nullable(),
};
const factSourceUnfinished = z.strictObject({ ...factSourceBase, state: z.literal("UNFINISHED"), pending: z.enum(PENDING_KEYS) });
const factSourceOther = z.strictObject({ ...factSourceBase, state: z.enum(NON_UNFINISHED_STATES as [Exclude<FactState, "UNFINISHED">, ...Exclude<FactState, "UNFINISHED">[]]) });
const factSourceLegacy = z.strictObject({ kind: z.literal("FACT"), printed: line(400) });
const source = z.union([
  factSourceUnfinished,
  factSourceOther,
  factSourceLegacy,
  z.strictObject({ kind: z.literal("MESSAGE"), messageId: z.uuid(), name: line(60), at: time }),
  z.strictObject({ kind: z.literal("WISH"), name: line(60) }),
  z.strictObject({ kind: z.literal("HELP"), title: line(200) }),
]);
const block = z.union([
  z.strictObject({ kind: z.literal("SENTENCE"), parts: z.array(part).min(1).max(32), sources: z.array(source).min(1).max(6) }),
  z.strictObject({ kind: z.literal("QUOTE"), messageId: z.uuid(), name: line(60), at: time, text: personText(4_000) }),
  z.strictObject({ kind: z.literal("HELP"), title: line(200), text: personText(4_000) }),
]);
const button = z.union([
  z.strictObject({ kind: z.literal("SOURCE"), messageId: z.uuid() }),
  z.strictObject({ kind: z.literal("SCREEN"), screen: z.enum(SCREENS) }),
  z.strictObject({ kind: z.literal("DRAFT"), draft: draftView }),
]);
/* Cards: a copy of the server's card shapes, held to them by the same test. Every word and figure in one is finished. */
const TEST_LINE = "This is a test version, and its coins have no value.";
const NO_RECORD = "Sync has no reviewed record of that coin. That does not mean it is good or bad.";
const NO_POOL_RECORD = "I have no record of this.";
const MOOD_LIMITS = "It is about Bitcoin, not your coins. It mostly repeats what prices already did. It does not say what comes next.";
const words = line(240);
const some = (max: number) => z.array(words).max(max);
const coinName = z.enum(["USDC", "XLM"]);
const common = <T extends string, const N extends string>(type: T, titles: readonly [N, ...N[]]) => ({
  type: z.literal(type),
  ref: ref("k"),
  title: z.enum(titles as [N, ...N[]]),
  source: z.strictObject({ words: line(80), at: time, oneSource: z.boolean() }),
  closing: z.literal("Sync doesn't give advice. That choice is yours."),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});
/** An option's figures for its picture. Null is not known, never zero. */
const optionFigures = z.strictObject({
  cashBps: z.int().min(0).max(10_000).nullable(),
  cash: atoms.nullable(), lent: atoms.nullable(), mayLend: atoms.nullable(), atRisk: atoms.nullable(),
}).refine(({ lent, mayLend, atRisk }) => atRisk === null || (lent !== null && mayLend !== null
  && [lent, mayLend, atRisk].every((v) => /^[0-9]{1,39}$/.test(v)) && BigInt(atRisk) >= BigInt(lent) + BigInt(mayLend)));
/** The short lines about a coin's issuer. All but the first two are something to look at. */
export const ISSUER_STATES = {
  NONE: "No issuer", SAME: "Issuer: the same as on record", NOT_CONFIRMED: "Issuer: not confirmed yet", NOT_SAME: "Issuer: not the one on record",
  PASTE: "Issuer: paste the address to compare", NOT_CHECKED: "Issuer: not checked", MISMATCH: "Issuer: did not match its website",
} as const;
type IssuerState = keyof typeof ISSUER_STATES;
/** The look back's line: day, hundredths of a percent of the start, and how many sources that day rests on. */
const graph = z.strictObject({
  from: z.iso.date(),
  points: z.array(z.tuple([z.int().min(0).max(40_000), z.int().min(0).max(1_000_000_000), z.literal([1, 2])])).min(2).max(240),
  fall: z.strictObject({ bps: z.int().min(-10_000).max(-1), high: z.int().min(0), low: z.int().min(0) }).nullable(),
  start: atoms, end: atoms,
  allCoin: z.strictObject({ end: atoms, fallBps: z.int().min(-10_000).max(-1).nullable() }).nullable(),
}).refine((g) => g.points[0]![0] === 0 && g.points.every((p, i) => i === 0 || p[0] > g.points[i - 1]![0])
  && (g.fall === null || (g.fall.high < g.fall.low && g.fall.low < g.points.length && g.points[g.fall.low]![1] <= g.points[g.fall.high]![1])));
const cardOption = z.strictObject({
  kind: z.enum(["NOW", "STEP", "ASKED"]),
  name: line(80),
  share: z.int().min(0).max(10_000).nullable(),
  asked: z.strictObject({ by: line(60), wrote: z.string().max(16).regex(/^(?:100|[1-9]?[0-9])(?:\.[0-9]{1,2})? ?(?:%|percent|per cent)$/i) }).nullable(),
  cash: words, lent: words, added: words, ifRateZero: words, worst: words, takeBack: words,
  changes: some(6), rules: z.enum(["AS_NOW", "NEW", "MORE_POWER"]), figures: optionFigures,
});
const cardOptions = z.array(cardOption).min(1).max(4).refine((list) =>
  list.every((o, i) => (o.kind === "NOW") === (i === 0) && (o.kind !== "ASKED" || i === list.length - 1) && (o.asked !== null) === (o.kind === "ASKED")
    && (o.share === null) === (o.kind === "NOW") && (o.rules === "AS_NOW") === (o.kind === "NOW")));
const card = z.discriminatedUnion("type", [
  z.strictObject({
    ...common("DRAFT", ["Rules from your chat", "A payment for you to check", "A request for you to check", "Adding money for you to check", "Swapping"]), net: z.literal("Test money"),
    body: z.strictObject({
      what: z.enum(["RULES", "PAYMENT", "REQUEST", "DEPOSIT", "SWAP"]), open: z.uuid().nullable(), only: line(80).nullable(),
      rows: z.array(z.strictObject({ label: line(80), now: words.nullable(), next: words.nullable(), said: some(6) })).max(12),
      read: words.nullable(), notes: some(10),
    }),
  }),
  z.strictObject({
    ...common("OPTIONS", ["What the group could do with its USDC", "What the group could do with its XLM"]), net: z.literal("Test money"),
    body: z.strictObject({ coin: coinName, basis: z.string().regex(/^[0-9a-f]{64}$/), options: cardOptions, worst: words, reason: words.nullable(), notes: some(6), pace: line(60).nullable() }),
  }),
  z.strictObject({
    ...common("LOOK_BACK", ["If some had been kept in cash", "How bad it got"]), net: z.enum(["Test money", "Real market"]),
    body: z.strictObject({
      what: z.enum(["KEEP_CASH", "HOW_BAD"]), coin: coinName, asked: words, banner: z.literal("What happened, not what will happen."),
      worst: words, result: words, beside: some(4), costs: words, data: words, leftOut: words, graph: graph.nullable(),
    }),
  }),
  z.strictObject({
    ...common("POOL", [
      "Blend lending pool, test money", "Aquarius swap pool, test money", "A pool Sync has no record of",
      "Second Blend lending pool, test money", "Sync's own test pool, test money",
    ]),
    net: z.enum(["Test money", "Real market"]),
    body: z.strictObject({
      circle: z.enum(["REVIEWED", "KNOWN", "UNKNOWN"]),
      circleLine: words,
      address: z.string().max(70).regex(/^(?:(?:[A-Za-z0-9]{1,12}:)?G[A-Z2-7]{55}|C[A-Z2-7]{55})$/).nullable(),
      coins: some(6),
      howMuch: some(6),
      yourPart: words.nullable(),
      canGetOut: words,
      costOrRate: some(4),
      whoCanChange: some(4),
      wentWrongBefore: some(4),
      loss: z.strictObject({ asked: words, lines: some(6), noFees: words.nullable(), toZero: words.nullable() }).nullable(),
      warnings: some(6),
    }),
  }).refine((c) => c.body.circle !== "UNKNOWN" || c.body.circleLine === NO_POOL_RECORD),
  z.strictObject({
    ...common("COIN", ["About XLM", "About USDC"]), net: z.literal("Real market"),
    body: z.strictObject({
      coin: coinName, name: line(80), use: words, issuer: words, price: words, moves: words,
      powers: z.strictObject({ words, checkedOn: time }), more: some(12),
      short: z.strictObject({
        price: z.string().max(40).regex(/^[0-9]+(?:\.[0-9]+)?$/).nullable(), about: line(60), low: line(80), power: line(60),
        issuer: z.enum(Object.keys(ISSUER_STATES) as [IssuerState, ...IssuerState[]]),
      }),
    }),
  }),
  z.strictObject({
    ...common("UNKNOWN_COIN", ["A coin Sync has no record of"]), net: z.literal("Real market"),
    body: z.strictObject({
      says: z.literal(NO_RECORD),
      address: z.string().max(70).regex(/^(?:(?:[A-Za-z0-9]{1,12}:)?G[A-Z2-7]{55}|C[A-Z2-7]{55})$/).nullable(),
    }),
  }),
  z.strictObject({
    ...common("MOOD", ["The market's mood"]), net: z.literal("Real market"),
    body: z.strictObject({
      figure: z.string().max(40).regex(/^(?:(?:100|[1-9]?[0-9]) of 100, "(?:extreme fear|fear|neutral|greed|extreme greed)"|not known)$/),
      limits: z.literal(MOOD_LIMITS),
    }),
  }),
]);
export type Card = z.infer<typeof card>;
export type DraftCardData = Extract<Card, { type: "DRAFT" }>;
const shownCard = z.union([card, z.strictObject({ type: z.literal("TEST_LINE"), words: z.literal(TEST_LINE) })]);

export const shownAnswerSchema = z.strictObject({
  outcome: z.enum(["ANSWER", "NEEDS_CLARIFYING", "CANNOT_ANSWER", "NOT_ALLOWED"]),
  ask: z.enum(["NOTHING", "WHICH_PERSON", "HOW_MUCH", "WHICH_COIN", "WHICH_OF_THESE", "SAY_IT_ANOTHER_WAY"]),
  reason: z.enum(REASON_CODES).nullable(),
  blocks: z.array(block).max(6),
  unknown: z.array(line(400)).max(4),
  buttons: z.array(button).max(3),
  searched: z.array(line(80)).max(5),
  catchUp: z.strictObject({ from: time, to: time, read: z.int().min(0).max(200), mayNotRead: z.int().min(0).max(1_000_000), mostUnread: z.boolean() }).nullable(),
  closing: z.enum(["NO_ADVICE"]).nullable().default(null),
  noAi: z.boolean().default(false),
  cards: z.exactOptional(z.array(shownCard).min(1).max(6)),
}).refine((a) => !a.cards?.some((c) => c.type === "MOOD") || (!a.cards.some((c) => c.type === "OPTIONS") && !a.buttons.some((b) => b.kind === "DRAFT"))
).refine((a) => {
  const cards = a.cards ?? [];
  const figures = a.unknown.length > 0 || a.blocks.some((b) => b.kind === "SENTENCE" && b.sources.some((s) => s.kind === "FACT"));
  const real = cards.findIndex((c) => c.type !== "TEST_LINE" && c.net === "Real market");
  const lines = cards.filter((c) => c.type === "TEST_LINE").length;
  if (real === -1 || !(figures || cards.some((c) => c.type !== "TEST_LINE" && c.net === "Test money"))) return lines === 0;
  return lines === 1 && cards[real - 1]?.type === "TEST_LINE" && cards.slice(real).every((c) => c.type !== "TEST_LINE" && c.net === "Real market");
});
export type ShownAnswer = z.infer<typeof shownAnswerSchema>;
export type AnswerBlock = ShownAnswer["blocks"][number];
export type AnswerSource = z.infer<typeof source>;

/** Nothing but plain JSON: no prototype keys, which a schema may skip without saying so, and not too deep. */
function plain(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || depth >= 16) return false;
  if (Array.isArray(value)) return value.every((item) => plain(item, depth + 1));
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.getOwnPropertyNames(value).every((key) => !["__proto__", "prototype", "constructor"].includes(key)
    && plain((value as Record<string, unknown>)[key], depth + 1));
}

/** An answer as the page draws it. Every card is drawn whole by its own component, in the order the server sent. */
export type PictureCard = Exclude<Card, DraftCardData>;
export type CardOf<T extends Card["type"]> = Extract<Card, { type: T }>;
export type ReadBlock = AnswerBlock | { kind: "DRAFT"; card: DraftCardData } | { kind: "CARD"; card: PictureCard } | { kind: "TEST_LINE"; words: string };
export type ReadAnswer = Omit<ShownAnswer, "blocks"> & { blocks: ReadBlock[] };

/** The answer, or null when any part of it is not understood: then none of it is shown, and no card is ever left out. */
export function readAnswer(value: unknown): ReadAnswer | null {
  if (!plain(value)) return null;
  const answer = shownAnswerSchema.safeParse(value).data;
  if (!answer?.cards) return answer ?? null;
  return {
    ...answer,
    blocks: [...answer.blocks, ...answer.cards.map((c): ReadBlock =>
      c.type === "TEST_LINE" ? { kind: "TEST_LINE", words: c.words } : c.type === "DRAFT" ? { kind: "DRAFT", card: c } : { kind: "CARD", card: c })],
  };
}

/** Fixed lines that are ours, shown under an answer when it says so. */
export const CLOSING = { NO_ADVICE: "Sync doesn't give advice. That choice is yours." } as const;
export const pendingOf = (printed: string): string | null => PENDING_ENDINGS.find((words) => printed.endsWith(` · ${words}`)) ?? null;

export interface FactInfo {
  readonly printed: string;
  readonly value: string;
  readonly what: string;
  readonly source: string | null;
  readonly at: string | null;
  readonly legacyWhen: string | null;
  readonly state: FactState;
  readonly pendingWords: string | null;
}

const UNKNOWN_VALUE_STATES: Readonly<Record<string, FactState>> = {
  "not known": "UNKNOWN",
  "sources disagree": "DISPUTED",
  "not offered": "NOT_OFFERED",
  "switched off": "SWITCHED_OFF",
  "not shown": "NOT_ALLOWED",
  "could not read back that far": "NOT_READ",
};

/** Reads structured fields from a FACT source, or falls back to parsing `printed` for answers stored before they existed. */
export function factInfoOf(printed: string, factSource?: Extract<AnswerSource, { kind: "FACT" }>): FactInfo {
  if (factSource && "value" in factSource) {
    const pendingWords = factSource.state === "UNFINISHED" ? PENDING_LABELS[factSource.pending] : null;
    return {
      printed,
      value: factSource.value,
      what: factSource.what,
      source: factSource.source,
      at: factSource.at,
      legacyWhen: null,
      state: factSource.state,
      pendingWords,
    };
  }
  const pendingWords = pendingOf(printed);
  let body = pendingWords ? printed.slice(0, -(pendingWords.length + 3)) : printed;
  const stale = body.endsWith(" (old)");
  if (stale) body = body.slice(0, -6);
  const segments = body.split(" · ");
  const value = segments[0] ?? body;
  const what = segments.length >= 2 ? segments[1]! : "";
  const sourceSegment = segments.length >= 3 ? segments.slice(2).join(" · ") : null;
  let source: string | null = sourceSegment;
  let legacyWhen: string | null = null;
  if (sourceSegment !== null) {
    const matched = SOURCE_WORDS.find((word) => sourceSegment === word || sourceSegment.startsWith(`${word} `));
    if (matched) {
      source = matched;
      const tail = sourceSegment.slice(matched.length).trim();
      legacyWhen = tail ? `${tail} UTC` : null;
    }
  }
  const state: FactState = pendingWords ? "UNFINISHED" : stale ? "STALE" : UNKNOWN_VALUE_STATES[value.toLowerCase()] ?? "OK";
  return { printed, value, what, source, at: null, legacyWhen, state, pendingWords };
}

export const CANNOT_ANSWER = "I can't answer that safely.";
export const NO_AI = "From the app, no AI";
/** The first of the app's own words to somebody in distress. Beside that answer the page shows nothing that asks or offers. */
export const DISTRESS_TITLE = "Sync can't help with this.";
export function isDistress(turn: { readonly answer: unknown }): boolean {
  const answer = turn.answer === null ? null : readAnswer(turn.answer);
  const first = answer?.blocks[0];
  return !!answer?.noAi && first?.kind === "HELP" && first.title === DISTRESS_TITLE;
}

/** Whether a message asks for Sync, read the same way the server reads it. */
export function mentionsSync(text: string): boolean {
  for (const found of text.matchAll(/(?<![\p{L}\p{N}\p{M}\p{Cf}_@.])@([\p{L}\p{N}\p{M}\p{Cf}_]+)(?![\p{L}\p{N}\p{M}\p{Cf}_@-]|\.[\p{L}\p{N}])/gu)) {
    const username = normalizeUsername(found[1]!);
    if (username === "sync" && USERNAME_PATTERN.test(username)) return true;
  }
  return false;
}

/** Whether the server has Sync's AI wired in. False until it says so, and then nothing of Sync's is drawn or asked. */
export const AssistantOn = createContext(false);
/** Whether the server has "What I understood" and "You two differ" switched on. These work also with the AI off. */
export const WishesOn = createContext(false);

/* The routes. */

type Method = "GET" | "POST" | "PUT" | "DELETE";
async function call<S extends z.ZodType>(method: Method, path: string, schema: S, options: { body?: unknown; key?: string; signal?: AbortSignal } = {}): Promise<z.output<S>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (method !== "GET") headers["idempotency-key"] = options.key ?? crypto.randomUUID();
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return limited(path, {
    method, headers, credentials: "same-origin",
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    ...(options.signal ? { signal: options.signal } : {}),
  }, async (response) => {
    if (!response.ok) {
      const failure = await failureOf(response);
      if (failure.code === "SESSION_EXPIRED" || failure.code === "UNAUTHENTICATED") sessionLost();
      throw failure;
    }
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ApiFailure("UNREACHABLE", response.status);
    return parsed.data;
  });
}

const id = encodeURIComponent;
export type CatchUpWindow = "SINCE_YESTERDAY" | "LAST_WEEK" | "LAST_200";

export const assistant = {
  groupStatus: (groupId: string, signal?: AbortSignal) =>
    call("GET", `/v1/groups/${id(groupId)}/assistant`, assistantStatusSchema, signal ? { signal } : {}),
  setMe: (on: boolean, noticeVersion: number | undefined, key: string) =>
    call("PUT", "/v1/assistant/me", assistantDoneSchema, { key, body: { on, ...(noticeVersion === undefined ? {} : { noticeVersion }) } }),
  setGroup: (groupId: string, on: boolean, key: string) =>
    call("PUT", `/v1/groups/${id(groupId)}/assistant`, assistantDoneSchema, { key, body: { on } }),
  consent: (groupId: string, noticeVersion: number, messageId: string | null, key: string) =>
    call("PUT", `/v1/groups/${id(groupId)}/assistant/consent`, assistantDoneSchema, { key, body: { noticeVersion, messageId } }),
  withdraw: (groupId: string, key: string) =>
    call("DELETE", `/v1/groups/${id(groupId)}/assistant/consent`, assistantDoneSchema, { key }),
  /** A question only its asker sees. It never goes to the group's messages. */
  askPrivately: (groupId: string, question: string, key: string) =>
    call("POST", "/v1/assistant/turns", assistantAskedSchema, { key, body: { groupId, question } }),
  catchUp: (groupId: string, window: CatchUpWindow, key: string) =>
    call("POST", `/v1/groups/${id(groupId)}/assistant/catch-up`, assistantAskedSchema, { key, body: { window } }),
  stop: (turnId: string, key: string) =>
    call("POST", `/v1/assistant/turns/${id(turnId)}/stop`, assistantDoneSchema, { key, body: {} }),
  wrong: (turnId: string, key: string) =>
    call("POST", `/v1/assistant/turns/${id(turnId)}/wrong`, assistantDoneSchema, { key, body: {} }),
  groupTurns: (groupId: string, messages: readonly string[], signal?: AbortSignal): Promise<{ turns: AssistantTurn[] }> =>
    call("GET", `/v1/groups/${id(groupId)}/assistant/turns?messages=${messages.map(id).join(",")}`, assistantTurnsSchema, signal ? { signal } : {}),
  privateTurns: (groupId: string, signal?: AbortSignal): Promise<{ turns: AssistantTurn[] }> =>
    call("GET", `/v1/assistant/turns?groupId=${id(groupId)}`, assistantTurnsSchema, signal ? { signal } : {}),
  /** One question and its answer, erased at once. */
  forgetTurn: (turnId: string, key: string) =>
    call("DELETE", `/v1/assistant/turns/${id(turnId)}`, assistantDoneSchema, { key }),
  /* What Sync remembers. These answer also with the AI switched off. */
  myWishes: (signal?: AbortSignal) => call("GET", "/v1/assistant/wishes", assistantWishesSchema, signal ? { signal } : {}),
  groupWishes: (groupId: string, signal?: AbortSignal) =>
    call("GET", `/v1/groups/${id(groupId)}/assistant/wishes`, assistantWishesSchema, signal ? { signal } : {}),
  /** The yes to a suggestion, and "still true". */
  keepWish: (wishId: string, key: string) => call("POST", `/v1/assistant/wishes/${id(wishId)}/keep`, assistantWishDoneSchema, { key, body: {} }),
  changeWish: (wishId: string, revision: number, words: string, key: string) =>
    call("PUT", `/v1/assistant/wishes/${id(wishId)}`, assistantWishDoneSchema, { key, body: { revision, words } }),
  forgetWish: (wishId: string, key: string) => call("DELETE", `/v1/assistant/wishes/${id(wishId)}`, assistantWishDoneSchema, { key }),
  undoForget: (wishId: string, key: string) => call("POST", `/v1/assistant/wishes/${id(wishId)}/undo`, assistantWishDoneSchema, { key, body: {} }),
  forgetEverything: (key: string) => call("DELETE", "/v1/assistant/memory", assistantDoneSchema, { key }),
  /* "What I understood" and "You two differ". A mark is no vote: nothing here proposes, signs or saves a rule. */
  understood: (turnId: string, signal?: AbortSignal) =>
    call("GET", `/v1/assistant/turns/${id(turnId)}/understood`, assistantUnderstoodSchema, signal ? { signal } : {}),
  /** One's own words from a message, kept for the group or for oneself alone. */
  rememberWish: (body: { groupId: string | null; topic: AssistantUnderstood["items"][number]["topic"]; words: string; sourceMessageId: string }, key: string) =>
    call("POST", "/v1/assistant/wishes", assistantWishDoneSchema, { key, body }),
  marks: (groupId: string, signal?: AbortSignal) =>
    call("GET", `/v1/groups/${id(groupId)}/assistant/marks`, assistantMarksSchema, signal ? { signal } : {}),
  /** One's own mark alone: the address and the body name nobody. */
  moveMark: (groupId: string, coin: MarkCoin, bps: number, revision: number, key: string) =>
    call("PUT", `/v1/groups/${id(groupId)}/assistant/marks`, assistantMarkDoneSchema, { key, body: { coin, bps, revision } }),
  withdrawMark: (groupId: string, coin: MarkCoin, key: string) =>
    call("POST", `/v1/groups/${id(groupId)}/assistant/marks/withdraw`, assistantMarkDoneSchema, { key, body: { coin } }),
  fillFromMarks: (groupId: string, coin: MarkCoin, key: string) =>
    call("POST", `/v1/groups/${id(groupId)}/assistant/marks/fill`, assistantMarkFillSchema, { key, body: { coin } }),
};
export type MarkCoin = AssistantMarks["cards"][number]["coin"];
export type AssistantApi = typeof assistant;

/* The live stream only says when something changed. */

export interface News { turnId: string; groupId: string | null; state: string }
const listeners = new Set<(news: News) => void>();
export function onAssistantNews(listener: (news: News) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function announceAssistantNews(data: unknown): void {
  const news = assistantNewsSchema.safeParse(data);
  if (news.success) for (const listener of listeners) listener(news.data);
}

/** "Read your list again": it carries no words and no id of a wish. */
const memoryListeners = new Set<(news: { groupId: string | null }) => void>();
export function onMemoryNews(listener: (news: { groupId: string | null }) => void): () => void {
  memoryListeners.add(listener);
  return () => { memoryListeners.delete(listener); };
}
export function announceMemoryNews(data: unknown): void {
  const news = assistantMemoryNewsSchema.safeParse(data);
  if (news.success) for (const listener of memoryListeners) listener(news.data);
}
