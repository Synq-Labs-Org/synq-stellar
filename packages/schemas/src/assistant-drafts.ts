/**
 * A form filled by asking: `GET /v1/assistant/drafts/:ref`. The link holds only `ref`. Every value is worked out again
 * by code, from the messages as they are at that moment, for the person who asked and nobody else (anybody else gets
 * RESOURCE_NOT_FOUND). Reading it creates, proposes and signs nothing.
 *
 * A field is either filled, with the person's own words to show beside it, or empty, with our sentence saying why.
 */
import { z } from "zod";
import { atomsSchema, hex32Schema, timestampSchema, uuidSchema } from "./common.ts";

export const assistantDraftPath = (ref: string): string => `/v1/assistant/drafts/${ref}`;

export const FORM_DRAFT_KINDS = ["RULES", "PAYMENT", "REQUEST", "DEPOSIT"] as const;
export type FormDraftKind = (typeof FORM_DRAFT_KINDS)[number];

// Sync drafts for dollar and XLM groups and payments only: nothing here is ever in euros.
const coin = z.enum(["USDC", "XLM"]);
const bps = z.number().int().min(0).max(10_000);
const pool = z.string().regex(/^C[A-Z2-7]{55}$/);
const from = z.literal("message");

/** The web's `RuleChange` (lib/asset-groups-rules.ts) with the source "message": what `fillRules` takes. */
export const draftRuleChangeSchema = z.discriminatedUnion("rule", [
  z.strictObject({ from, rule: z.literal("maxAction"), coin, atoms: atomsSchema }),
  z.strictObject({ from, rule: z.literal("maxPeriodSpend"), coin, atoms: atomsSchema }),
  z.strictObject({ from, rule: z.literal("agentBudget"), coin, atoms: atomsSchema }),
  z.strictObject({ from, rule: z.literal("minLiquidBps"), coin, bps }),
  z.strictObject({ from, rule: z.literal("poolShareBps"), coin, pool, bps }),
  z.strictObject({ from, rule: z.literal("agentDays"), days: z.number().int().min(1).max(365) }),
]);
export type DraftRuleChange = z.infer<typeof draftRuleChangeSchema>;
export type DraftRule = DraftRuleChange["rule"];
const rule = z.enum(["maxAction", "maxPeriodSpend", "agentBudget", "minLiquidBps", "poolShareBps", "agentDays"]);

/** One thing somebody wrote about a rule: their words, their name, their day. */
export const draftSaidSchema = z.strictObject({
  who: z.enum(["YOU", "MEMBER"]),
  name: z.string(),
  at: timestampSchema,
  /** As they wrote it. Shown as text, never as markup. */
  words: z.string(),
  /** What a press on this figure would put in the field. Null when their words name no one figure to offer. */
  offer: draftRuleChangeSchema.nullable(),
  /** The same figure as the one in the field: "also in Ravi's message". */
  same: z.boolean(),
});
export type DraftSaid = z.infer<typeof draftSaidSchema>;

export const DRAFT_RULE_EMPTY = [
  "DIFFERENT", "UNSURE", "ONLY_OTHERS", "FRACTION", "NO_COIN", "PERIOD", "POOL", "RANGE", "GONE",
] as const;
export const draftRuleFieldSchema = z.strictObject({
  rule,
  coin: coin.nullable(),
  pool: pool.nullable(),
  /** True: `changes` holds the value of this field. False: the field stays as it is in force. */
  filled: z.boolean(),
  why: z.enum(DRAFT_RULE_EMPTY).nullable(),
  sentence: z.string().nullable(),
  said: z.array(draftSaidSchema),
});
export type DraftRuleField = z.infer<typeof draftRuleFieldSchema>;

export const DRAFT_PERSON_EMPTY = ["NOT_NAMED", "SEVERAL", "NOT_KNOWN", "NAME_CHANGED", "UNSURE", "GONE"] as const;
export const DRAFT_COIN_EMPTY = ["NOT_NAMED", "SEVERAL", "UNSURE", "GONE"] as const;
export const DRAFT_AMOUNT_EMPTY = ["NOT_NAMED", "UNSURE", "NO_COIN", "PUBLIC_ALL", "NO_BALANCE", "GONE"] as const;

const emptyField = <const T extends readonly [string, ...string[]]>(why: T) =>
  z.strictObject({ filled: z.literal(false), why: z.enum(why), sentence: z.string() });

export const draftPersonSchema = z.discriminatedUnion("filled", [
  z.strictObject({
    filled: z.literal(true), userId: uuidSchema, username: z.string(), name: z.string(),
    photo: z.number().int().nullable(), words: z.string(),
    /** The last time the asker's money reached this person through the app. Null: never. */
    lastPaidAt: timestampSchema.nullable(),
  }),
  emptyField(DRAFT_PERSON_EMPTY),
]);
export const draftCoinSchema = z.discriminatedUnion("filled", [
  z.strictObject({ filled: z.literal(true), asset: coin, words: z.string() }),
  emptyField(DRAFT_COIN_EMPTY),
]);
export const draftAmountSchema = z.discriminatedUnion("filled", [
  z.strictObject({
    filled: z.literal(true), atoms: atomsSchema, words: z.string(),
    /** BALANCE: "all of it", read from the asker's own balance at `readAt`. */
    source: z.enum(["WORDS", "BALANCE"]), readAt: timestampSchema.nullable(),
  }),
  emptyField(DRAFT_AMOUNT_EMPTY),
]);

export const DRAFT_GONE = [
  "ENDED", "USED", "REPLACED", "RULES_CHANGED", "AI_OFF", "GROUP_OFF", "SWITCHED_OFF", "WITHDRAWN",
] as const;

const open = { status: z.literal("OPEN"), ref: uuidSchema, endsAt: timestampSchema };
const action = { ...open, question: z.string(), coin: draftCoinSchema, amount: draftAmountSchema };

export const assistantDraftSchema = z.union([
  z.strictObject({
    ...open, kind: z.literal("RULES"), groupId: uuidSchema,
    /** The hash of the rules in force the changes are made to; null where the group has none yet. */
    rulesHash: hex32Schema.nullable(),
    read: z.strictObject({ messages: z.number().int().min(0), since: timestampSchema.nullable() }),
    changes: z.array(draftRuleChangeSchema),
    fields: z.array(draftRuleFieldSchema),
    /** Our sentences for what was asked that only a person's own hand changes. */
    byHand: z.array(z.string()),
  }),
  z.strictObject({ ...action, kind: z.literal("PAYMENT"), groupId: uuidSchema.nullable(), person: draftPersonSchema }),
  z.strictObject({ ...action, kind: z.literal("REQUEST"), groupId: uuidSchema.nullable(), person: draftPersonSchema }),
  z.strictObject({ ...action, kind: z.literal("DEPOSIT"), groupId: uuidSchema }),
  /** The form opens empty, with this sentence. */
  z.strictObject({
    status: z.literal("GONE"), ref: uuidSchema, kind: z.enum(FORM_DRAFT_KINDS), groupId: uuidSchema.nullable(),
    reason: z.enum(DRAFT_GONE), sentence: z.string(),
  }),
]);
export type AssistantDraft = z.infer<typeof assistantDraftSchema>;
