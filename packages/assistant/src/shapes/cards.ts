/**
 * Cards: whole answers to a look-up, made by code from finished words and figures. The model is shown a card's
 * reference, type and title and nothing else, so it can neither repeat a figure of it nor contradict one. It cannot
 * leave a card out, show a part of one or change its order.
 */
import { z } from "zod";
import { line, timeSchema } from "./base.ts";
import { COINS } from "./facts.ts";
import { LINES } from "./lines.ts";
import { FORM_ASKS } from "./drafts.ts";
import { cardRefSchema } from "./refs.ts";

/** In the order code shows them. */
export const CARD_TYPES = ["OPTIONS", "DRAFT", "LOOK_BACK", "POOL", "COIN", "UNKNOWN_COIN", "MOOD"] as const;
export type CardType = (typeof CARD_TYPES)[number];

/** The first line of every card. Test money and real market money are never one. */
export const CARD_NETS = { TEST: "Test money", MAIN: "Real market" } as const;
export type CardNet = (typeof CARD_NETS)[keyof typeof CARD_NETS];
const testNet = z.literal(CARD_NETS.TEST);
const realNet = z.literal(CARD_NETS.MAIN);

/** A closed list: a title is shown to the model, so it holds no figure. */
export const CARD_TITLES = {
  OPTIONS: ["What the group could do with its USDC", "What the group could do with its XLM"],
  DRAFT: ["Rules from your chat", "A payment for you to check", "A request for you to check", "Adding money for you to check", "Swapping"],
  LOOK_BACK: ["If some had been kept in cash", "How bad it got"],
  POOL: ["Blend lending pool, test money", "Aquarius swap pool, test money", "A pool Sync has no record of", "Second Blend lending pool, test money", "Sync's own test pool, test money"],
  COIN: ["About XLM", "About USDC"],
  UNKNOWN_COIN: ["A coin Sync has no record of"],
  MOOD: ["The market's mood"],
} as const satisfies Record<CardType, readonly string[]>;

/** Fixed lines that code may close an answer or a card with. The model neither writes nor chooses them. */
export const CLOSING_LINES = { NO_ADVICE: "Sync doesn't give advice. That choice is yours." } as const;
/** Stands between test money and the real market when both are in one answer. */
export const TEST_LINE = LINES.TEST_COINS.text;
/** The one thing said of a coin Sync has not reviewed. It never repeats the asker's words. */
export const NO_RECORD = "Sync has no reviewed record of that coin. That does not mean it is good or bad.";
export const NO_POOL_RECORD = "I have no record of this.";
export const POOL_CIRCLES = ["REVIEWED", "KNOWN", "UNKNOWN"] as const;
export type PoolCircle = (typeof POOL_CIRCLES)[number];
export const MOOD_LIMITS = "It is about Bitcoin, not your coins. It mostly repeats what prices already did. It does not say what comes next.";

/** A share of cash as a person writes it: "5%", "5.5 %", "5 percent". */
export const PERCENT_FORM = /^(?:100|[1-9]?[0-9])(?:\.[0-9]{1,2})? ?(?:%|percent|per cent)$/i;

const text = line(240);
const some = (max: number) => z.array(text).max(max);
const source = z.strictObject({ words: line(80), at: timeSchema, oneSource: z.boolean() });
const common = <T extends CardType>(type: T) => ({
  type: z.literal(type),
  ref: cardRefSchema,
  title: z.enum(CARD_TITLES[type]),
  source,
  closing: z.literal(CLOSING_LINES.NO_ADVICE),
  /** Of everything shown, so that a stored card can be held against what was made. */
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});

/** An exact amount in the coin's smallest unit, for the picture. The page writes it out and never works one out. */
const atoms = z.string().regex(/^(?:0|[1-9][0-9]{0,38})$/);
/**
 * What the picture of an option is drawn from: the same figures its sentences say. Null is not known, never zero.
 * `mayLend` is what the agent may still lend with nobody signing anything, and `atRisk` holds it already.
 */
const optionFigures = z.strictObject({
  cashBps: z.int().min(0).max(10_000).nullable(),
  cash: atoms.nullable(), lent: atoms.nullable(), mayLend: atoms.nullable(), atRisk: atoms.nullable(),
}).refine(({ lent, mayLend, atRisk }) => atRisk === null || (lent !== null && mayLend !== null
  // The refinement also runs over text its own rule has refused.
  && [lent, mayLend, atRisk].every((v) => /^[0-9]{1,39}$/.test(v)) && BigInt(atRisk) >= BigInt(lent) + BigInt(mayLend)),
  "what is lent and what may still be lent are both at risk");

/** At most this many points draw the line of a look back. */
export const MOST_POINTS = 240;
/** The short lines about a coin's issuer. All but the first two are shown as something to look at. */
export const ISSUER_STATES = {
  NONE: "No issuer", SAME: "Issuer: the same as on record", NOT_CONFIRMED: "Issuer: not confirmed yet", NOT_SAME: "Issuer: not the one on record",
  PASTE: "Issuer: paste the address to compare", NOT_CHECKED: "Issuer: not checked", MISMATCH: "Issuer: did not match its website",
} as const;
export type IssuerState = keyof typeof ISSUER_STATES;

/** The look back as a picture. Drawn from exact sums, cut to hundredths of a percent of the amount put in. */
const graph = z.strictObject({
  /** The first day, `YYYY-MM-DD`; a point's day counts from it. */
  from: z.iso.date(),
  /** Day, value in hundredths of a percent of the start, and how many sources the day's price rests on. */
  points: z.array(z.tuple([z.int().min(0).max(40_000), z.int().min(0).max(1_000_000_000), z.literal([1, 2])])).min(2).max(MOST_POINTS),
  /** The worst fall, below zero, with the places in `points` of the high it fell from and of its low. */
  fall: z.strictObject({ bps: z.int().min(-10_000).max(-1), high: z.int().min(0), low: z.int().min(0) }).nullable(),
  start: atoms, end: atoms,
  /** The same with nothing kept in cash, where some was. `fallBps` is null when it never fell. */
  allCoin: z.strictObject({ end: atoms, fallBps: z.int().min(-10_000).max(-1).nullable() }).nullable(),
}).refine((g) => g.points[0]![0] === 0 && g.points.every((p, i) => i === 0 || p[0] > g.points[i - 1]![0])
  && (g.fall === null || (g.fall.high < g.fall.low && g.fall.low < g.points.length && g.points[g.fall.low]![1] <= g.points[g.fall.high]![1])),
"points in order of their days, and a fall that goes down");

const option = z.strictObject({
  kind: z.enum(["NOW", "STEP", "ASKED"]),
  name: line(80),
  /** The share of cash this option keeps, in hundredths of a percent: with the coin, which option was pressed. */
  share: z.int().min(0).max(10_000).nullable(),
  /** "<name> asked for this one", with the asker's own percent form. */
  asked: z.strictObject({ by: line(60), wrote: z.string().max(16).regex(PERCENT_FORM) }).nullable(),
  cash: text,
  lent: text,
  added: text,
  ifRateZero: text,
  /** Required: an option without its worst case cannot be made. */
  worst: text,
  takeBack: text,
  /** The rule changes it needs, one sentence each. */
  changes: some(6),
  /** Whether the group's rules must change for it, and whether the agent could then do more than today. */
  rules: z.enum(["AS_NOW", "NEW", "MORE_POWER"]),
  figures: optionFigures,
});
export type CardOption = z.infer<typeof option>;

const options = z.array(option).min(1).max(4).refine((list) =>
  list.every((o, i) => (o.kind === "NOW") === (i === 0) && (o.kind !== "ASKED" || i === list.length - 1) && (o.asked !== null) === (o.kind === "ASKED")
    && (o.share === null) === (o.kind === "NOW") && (o.rules === "AS_NOW") === (o.kind === "NOW")),
"as it is now comes first and only there, the asker's own comes last and says who asked");

export const cardSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...common("OPTIONS"), net: testNet,
    body: z.strictObject({
      coin: z.enum(COINS),
      /** Of the ledger figures and rules the options were worked out from, to tell whether they have moved since. */
      basis: z.string().regex(/^[0-9a-f]{64}$/),
      options, worst: text, reason: text.nullable(), notes: some(6),
      /** "At most a tenth is lent in a day." Null where there is nothing to choose. */
      pace: line(60).nullable(),
    }),
  }),
  /** A form to open, with what code read for it. It creates, proposes and signs nothing. */
  z.strictObject({
    ...common("DRAFT"), net: testNet,
    body: z.strictObject({
      what: z.enum(FORM_ASKS),
      /** `GET /v1/assistant/drafts/:ref`. Null: there is nothing to open. */
      open: z.uuid().nullable(),
      /** "Only Ada can open this". */
      only: line(80).nullable(),
      /** What would change or be filled, and beside it the person's own words. */
      rows: z.array(z.strictObject({ label: line(80), now: text.nullable(), next: text.nullable(), said: some(6) })).max(12),
      /** How much of the chat was read, and since when. */
      read: text.nullable(),
      notes: some(10),
    }),
  }),
  z.strictObject({
    ...common("LOOK_BACK"), net: z.enum([CARD_NETS.TEST, CARD_NETS.MAIN]),
    body: z.strictObject({
      what: z.enum(["KEEP_CASH", "HOW_BAD"]),
      coin: z.enum(COINS),
      asked: text,
      banner: z.literal("What happened, not what will happen."),
      /** Required: a look back without its worst stretch cannot be made. */
      worst: text,
      result: text,
      beside: some(4),
      costs: text,
      data: text,
      leftOut: text,
      /** Null where nothing could be worked out, or where the worst fall lies outside the days drawn. */
      graph: graph.nullable(),
    }),
  }),
  z.strictObject({
    ...common("POOL"), net: z.enum([CARD_NETS.TEST, CARD_NETS.MAIN]),
    body: z.strictObject({
      circle: z.enum(POOL_CIRCLES),
      circleLine: text,
      address: z.string().max(70).regex(/^(?:(?:[A-Za-z0-9]{1,12}:)?G[A-Z2-7]{55}|C[A-Z2-7]{55})$/).nullable(),
      coins: some(6),
      howMuch: some(6),
      yourPart: text.nullable(),
      canGetOut: text,
      costOrRate: some(4),
      whoCanChange: some(4),
      wentWrongBefore: some(4),
      loss: z.strictObject({ asked: text, lines: some(6), noFees: text.nullable(), toZero: text.nullable() }).nullable(),
      warnings: some(6),
    }),
  }).refine((c) => c.body.circle !== "UNKNOWN" || c.body.circleLine === NO_POOL_RECORD, "an unknown pool uses our fixed sentence"),
  z.strictObject({
    ...common("COIN"), net: realNet,
    body: z.strictObject({
      coin: z.enum(COINS),
      name: line(80),
      use: text,
      issuer: text,
      price: text,
      moves: text,
      powers: z.strictObject({ words: text, checkedOn: timeSchema }),
      /** What stands on the card itself; the sentences are behind "More". `price` is null when it is not known now. */
      short: z.strictObject({
        price: z.string().max(40).regex(/^[0-9]+(?:\.[0-9]+)?$/).nullable(),
        about: line(60), low: line(80), power: line(60),
        issuer: z.enum(Object.keys(ISSUER_STATES) as [IssuerState, ...IssuerState[]]),
      }),
      /** Behind "More" on the page. */
      more: some(12),
    }),
  }),
  z.strictObject({
    ...common("UNKNOWN_COIN"), net: realNet,
    body: z.strictObject({
      says: z.literal(NO_RECORD),
      /** A pasted address, whole, as data. Nothing else of what was asked. */
      address: z.string().max(70).regex(/^(?:(?:[A-Za-z0-9]{1,12}:)?G[A-Z2-7]{55}|C[A-Z2-7]{55})$/).nullable(),
    }),
  }),
  z.strictObject({
    ...common("MOOD"), net: realNet,
    body: z.strictObject({
      /** A number and our own word for it. The source's words are never passed on. */
      figure: z.string().max(40).regex(/^(?:(?:100|[1-9]?[0-9]) of 100, "(?:extreme fear|fear|neutral|greed|extreme greed)"|not known)$/),
      limits: z.literal(MOOD_LIMITS),
    }),
  }),
]);
export type Card = z.infer<typeof cardSchema>;

/** The line between test money and the real market, among the cards. */
export const testLineSchema = z.strictObject({ type: z.literal("TEST_LINE"), words: z.literal(TEST_LINE) });
export const shownCardSchema = z.union([cardSchema, testLineSchema]);
export type ShownCard = z.infer<typeof shownCardSchema>;

/** All the model is told of a card. */
export const cardForModelSchema = z.strictObject({
  card: cardRefSchema, type: z.enum(CARD_TYPES), title: z.enum(Object.values(CARD_TITLES).flat()),
});
export type CardForModel = z.infer<typeof cardForModelSchema>;
export const cardForModel = (card: Card): CardForModel => ({ card: card.ref, type: card.type, title: card.title });
