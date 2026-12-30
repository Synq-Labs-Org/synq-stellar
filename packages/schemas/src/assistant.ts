/**
 * What the page sends to and reads from Sync's AI. These routes exist only where the AI is switched on in the server's
 * settings. `answer` is the shown answer of `@sync-stellar/assistant/shapes`, which this package may not import.
 */
import { z } from "zod";
import { uuidSchema } from "./common.ts";

const noticeVersion = z.int().min(1).max(1_000_000);

export const assistantMeBodySchema = z.strictObject({ on: z.boolean(), noticeVersion: noticeVersion.optional() });
export const assistantGroupBodySchema = z.strictObject({ on: z.boolean() });
/** `messageId` is the question the yes was asked for, or null. */
export const assistantConsentBodySchema = z.strictObject({ noticeVersion, messageId: uuidSchema.nullable() });
export const assistantAskBodySchema = z.strictObject({ groupId: uuidSchema.nullable(), question: z.string().min(1).max(4_000) });
export const assistantCatchUpBodySchema = z.strictObject({ window: z.enum(["SINCE_YESTERDAY", "LAST_WEEK", "LAST_200"]) });
export const assistantEmptyBodySchema = z.strictObject({});
/** Message ids separated by commas. */
export const assistantTurnsQuerySchema = z.strictObject({ messages: z.string().max(2_000) });
export const assistantPrivateQuerySchema = z.strictObject({ groupId: uuidSchema.optional() });

export const assistantNoticeSchema = z.strictObject({ version: noticeVersion, lines: z.array(z.string()).min(1) });
/** `reason` and `sentence` are null together. */
const why = { reason: z.string().nullable(), sentence: z.string().nullable() };
export const assistantStatusSchema = z.strictObject({
  available: z.boolean(), ...why,
  /** `switch` UNSET: never touched, so a group's yes governs there; private questions need ON. */
  me: z.strictObject({ on: z.boolean(), switch: z.enum(["ON", "OFF", "UNSET"]) }),
  group: z.strictObject({
    allowed: z.boolean(),
    on: z.boolean(),
    consented: z.boolean(),
    consentedOlder: z.boolean(),
    newLines: z.array(z.string()),
  }).nullable(),
  notice: assistantNoticeSchema,
  ownNotice: assistantNoticeSchema,
});
export const assistantTurnSchema = z.strictObject({
  id: uuidSchema,
  kind: z.enum(["GROUP", "PRIVATE", "CATCH_UP", "UNDERSTAND"]),
  asker: uuidSchema,
  questionEvent: uuidSchema.nullable(),
  question: z.string().nullable(),
  state: z.enum(["QUEUED", "RUNNING", "DONE", "FAILED", "STOPPED", "REFUSED"]),
  ...why,
  answer: z.record(z.string(), z.json()).nullable(),
  wrong: z.strictObject({ by: uuidSchema, at: z.string() }).nullable(),
  createdAt: z.string(),
});
export type AssistantTurn = z.infer<typeof assistantTurnSchema>;
export const assistantTurnsSchema = z.strictObject({ turns: z.array(assistantTurnSchema) });
/** The reply to asking: the turn, or why there is none. */
export const assistantAskedSchema = z.strictObject({ turn: z.strictObject({ id: uuidSchema, state: z.string() }).nullable(), ...why });
export const assistantDoneSchema = z.strictObject({ ok: z.boolean(), ...why });

/** For whoever watches the server. No id, no text and no money. */
export const assistantHealthSchema = z.strictObject({
  on: z.boolean(), reason: z.string().nullable(), waiting: z.int().min(0), oldestSeconds: z.int().min(0),
});
export type AssistantHealth = z.infer<typeof assistantHealthSchema>;

/** The one thing sent over the live stream, as `event: assistant`. The words are read over the routes. */
export const assistantNewsSchema = z.strictObject({ turnId: uuidSchema, groupId: uuidSchema.nullable(), state: z.string() });

/** What Sync remembers: a person's wishes. `words` longer than may be kept is refused with a code, not here. */
export const assistantWishBodySchema = z.strictObject({
  groupId: uuidSchema.nullable(),
  topic: z.enum(["GOAL", "TIMING", "TASTE_FOR_RISK", "THINGS_TO_AVOID", "HOW_TO_EXPLAIN"]),
  words: z.string().min(1).max(2_000),
  /** The person's own message these words stand in, when they were taken from one. The wish goes with that message. */
  sourceMessageId: uuidSchema.optional(),
});
/** `revision` is the one on screen. */
export const assistantWishChangeBodySchema = z.strictObject({ revision: z.int().min(1).max(1_000_000), words: z.string().min(1).max(2_000) });
export const assistantWishSchema = z.strictObject({
  id: uuidSchema,
  group: z.strictObject({ id: uuidSchema, name: z.string() }).nullable(),
  owner: z.strictObject({ id: uuidSchema, name: z.string() }),
  topic: assistantWishBodySchema.shape.topic,
  /** Null when private words cannot be opened just now. It can still be forgotten. */
  words: z.string().nullable(),
  state: z.enum(["SUGGESTED", "CONFIRMED"]),
  revision: z.int().min(1),
  saidAt: z.string(),
  until: z.string(),
  readable: z.boolean(),
  unreadableReason: z.enum(["NOT_CONFIRMED", "EXPIRED", "NO_CONSENT", "BEFORE_CONSENT", "OWN_SWITCH_OFF", "SOURCE_GONE", "HELD_BACK"]).nullable(),
});
export type AssistantWish = z.infer<typeof assistantWishSchema>;
export const assistantWishesSchema = z.strictObject({ wishes: z.array(assistantWishSchema) });
/** `reason` is null when it was done. */
export const assistantWishDoneSchema = z.strictObject({
  ok: z.boolean(), id: uuidSchema.nullable(),
  reason: z.enum(["NOT_FOUND", "CHANGED", "NOT_KEPT", "TOO_LONG", "TOO_MANY", "UNAVAILABLE"]).nullable(),
});
export type AssistantWishDone = z.infer<typeof assistantWishDoneSchema>;

/** Sent over the live stream as `event: memory`: read the list again. `groupId` is null for private ones. */
export const assistantMemoryNewsSchema = z.strictObject({ groupId: uuidSchema.nullable() });

/**
 * "What I understood": quotes from messages an answer read, each with whose words. `rememberable` only for one's own
 * words that may be kept (no figures).
 */
export const assistantUnderstoodSchema = z.strictObject({
  items: z.array(z.strictObject({
    messageId: uuidSchema,
    who: z.strictObject({ id: uuidSchema, name: z.string() }),
    mine: z.boolean(),
    words: z.string().min(1).max(4_000),
    at: z.string(),
    topic: assistantWishBodySchema.shape.topic,
    rememberable: z.boolean(),
    remembered: z.boolean(),
  })),
});
export type AssistantUnderstood = z.infer<typeof assistantUnderstoodSchema>;

/**
 * "You two differ": each person's own mark for how much stays in cash, with their words. A mark is no vote, signature or
 * preference.
 */
const markCoin = z.enum(["USDC", "XLM"]);
const bps = z.int().min(0).max(10_000);
export const assistantMarksSchema = z.strictObject({
  /** False: the server does not have this switched on. */
  on: z.boolean(),
  cards: z.array(z.strictObject({
    coin: markCoin,
    agreed: z.boolean(),
    /** Equal marks, and a form can be filled from them by this reader now. */
    canFill: z.boolean(),
    marks: z.array(z.strictObject({
      who: z.strictObject({ id: uuidSchema, name: z.string() }),
      mine: z.boolean(),
      bps,
      revision: z.int().min(1),
      words: z.string().min(1).max(400),
      saidAt: z.string(),
      movedAt: z.string().nullable(),
    })),
  })),
});
export type AssistantMarks = z.infer<typeof assistantMarksSchema>;
export const assistantMarkMoveBodySchema = z.strictObject({ coin: markCoin, bps, revision: z.int().min(1) });
export const assistantMarkCoinBodySchema = z.strictObject({ coin: markCoin });
export const assistantMarkDoneSchema = z.strictObject({ ok: z.boolean(), reason: z.enum(["NOT_FOUND", "CHANGED", "TOO_FAST", "OFF"]).nullable() });
export type AssistantMarkDone = z.infer<typeof assistantMarkDoneSchema>;
/** The reference of a filled form, or why there is none. */
export const assistantMarkFillSchema = z.strictObject({ ref: uuidSchema.nullable(), reason: z.enum(["OFF", "CHANGED"]).nullable() });
