/**
 * Drafts fill a form that a person checks and presses. The model says only what kind of thing is asked for; code reads
 * the values. An amount somebody else chose (a request, an invoice) cannot fill a form.
 */
import { z } from "zod";
import { atomsSchema, COINS, COIN_DECIMALS, type Coin, type Fact, type KnownFact } from "./facts.ts";
import { parseDecimal } from "@sync-stellar/domain";
import { ledgerSchema, line, timeSchema } from "./base.ts";
import { factRefOrEmpty, factRefSchema, messageRefSchema, draftRefSchema, type FactRef } from "./refs.ts";
import { locate, mentions, type Span } from "./words.ts";
import { USERNAME_PATTERN } from "@sync-stellar/schemas";
import { plainAmount } from "./amounts.ts";

/** Words copied from the question; "" leaves the field empty. */
export const questionWords = (max: number) => z.string().max(max);
type Source =
  | { from: "QUESTION"; words: string; fact: "" }
  | { from: "LEDGER"; words: ""; fact: FactRef }
  | { from: "NONE"; words: ""; fact: "" };
export type AmountSource = Source;
/**
 * One flat object rather than a union, so that the tool list stays within what Claude accepts. Only the field that
 * `from` names may be filled. There is no other `from`.
 */
export const amountSourceSchema = z.strictObject({ from: z.enum(["QUESTION", "LEDGER", "NONE"]), words: questionWords(64), fact: factRefOrEmpty })
  .refine((s) => (s.from === "QUESTION" || s.words === "") && (s.from === "LEDGER") === (s.fact !== ""), "only the field that `from` names") as unknown as z.ZodType<AmountSource, AmountSource>;

/** Figures that are the asker's own, so nobody else chose them. */
export const DRAFTABLE_LABELS = ["YOUR_BALANCE", "YOUR_SHARE_VALUE"] as const;
export type DraftableFact = KnownFact & { source: "LEDGER"; state: "OK"; label: (typeof DRAFTABLE_LABELS)[number] };
export const mayFillDraft = (fact: Fact): fact is DraftableFact =>
  fact.state === "OK" && fact.source === "LEDGER" && fact.value.kind === "MONEY" && (DRAFTABLE_LABELS as readonly string[]).includes(fact.label);

/** The amount the words say: digits with a full stop, more than zero. "ten", "1,000" or "2k" fill nothing. */
export function amountInWords(words: string): string | null {
  try {
    const atoms = parseDecimal(words, COIN_DECIMALS);
    return atoms > 0n ? atoms.toString() : null;
  } catch {
    return null;
  }
}

/** A coin is named as "USDC" or "XLM" and in no other way: "dollars" or "$" fill nothing. */
export const coinInWords = (words: string): Coin | null => COINS.find((c) => c.toLowerCase() === words.toLowerCase()) ?? null;

/** Rule names of the signed group rules that hold no address. */
export const DRAFT_RULES = [
  "objective", "horizonDays", "minLiquidBps", "maxPoolExposureBps", "maxActionAtoms", "maxTurnoverAtoms", "turnoverPeriodSeconds",
  "maxCostAtoms", "borrowingAllowed", "debtCapAtoms", "minHealthBps", "oracleMaxAgeSeconds", "oracleMaxDeviationBps", "maxExitDays",
] as const;
export type DraftRule = (typeof DRAFT_RULES)[number];

/**
 * All the model may put in the draft tool: what kind of thing is asked for. No value, person, address, message or word
 * comes from it: code reads the question and the chat itself (`../words/drafting/`).
 */
export const FORM_ASKS = ["RULES", "PAYMENT", "REQUEST", "DEPOSIT", "SWAP"] as const;
export const draftInputSchema = z.strictObject({ kind: z.enum(FORM_ASKS) });
export type DraftInput = z.infer<typeof draftInputSchema>;
export type DraftKind = DraftInput["kind"];

const span = z.strictObject({ start: z.int().min(0).max(4_000), end: z.int().min(1).max(4_000) });
/** Written by code beside each filled field. */
export const askerOriginSchema = z.strictObject({ from: z.literal("ASKER"), span });
export const ledgerOriginSchema = z.strictObject({ from: z.literal("LEDGER"), fact: factRefSchema, ledger: ledgerSchema.nullable(), readAt: timeSchema });
const messageOrigin = z.strictObject({ from: z.literal("MESSAGE"), message: messageRefSchema, span });

const filledCoin = z.strictObject({ value: z.enum(COINS), origin: z.union([askerOriginSchema, ledgerOriginSchema]) }).nullable();
const filledAmount = z.strictObject({ value: atomsSchema.refine((s) => s !== "0", "zero"), origin: z.union([askerOriginSchema, ledgerOriginSchema]) }).nullable();
const filledPerson = z.strictObject({ value: z.string().regex(USERNAME_PATTERN), origin: askerOriginSchema }).nullable();
const filledNote = z.strictObject({ value: line(280), origin: askerOriginSchema }).nullable();
const filledNumber = z.strictObject({ value: z.int().min(1).max(3_650), origin: askerOriginSchema }).nullable();

/** An amount is filled only beside its coin. A recurring buy's coin is the group's own and is fixed by the form. */
const isNamed = (d: { coin?: unknown; sell?: unknown; amount?: unknown; amountEach?: unknown }): boolean =>
  "amountEach" in d || d.amount === null || ("coin" in d ? d.coin : d.sell) !== null;

/** The draft as the form gets it. A null field stays empty. Nothing is created until the person presses. */
export const draftViewSchema = z.strictObject({
  ref: draftRefSchema,
  endsAt: timeSchema,
  fields: z.union([
    z.strictObject({ kind: z.literal("PAYMENT"), to: filledPerson, coin: filledCoin, amount: filledAmount, note: filledNote }),
    z.strictObject({ kind: z.literal("REQUEST"), from: filledPerson, coin: filledCoin, amount: filledAmount, note: filledNote }),
    z.strictObject({ kind: z.literal("DEPOSIT"), coin: filledCoin, amount: filledAmount }),
    z.strictObject({ kind: z.literal("SWAP"), sell: filledCoin, amount: filledAmount }),
    z.strictObject({ kind: z.literal("RECURRING"), amountEach: filledAmount, everyDays: filledNumber, times: filledNumber }),
    z.strictObject({ kind: z.literal("RULES"), changes: z.array(z.strictObject({ rule: z.enum(DRAFT_RULES), origin: messageOrigin, words: line(280) })).min(1).max(8) }),
  ]).refine((d) => !("coin" in d || "sell" in d || "amountEach" in d) || isNamed(d), "an amount without a named coin"),
});
export type DraftView = z.infer<typeof draftViewSchema>;

/**
 * The amount of a payment, request, deposit, swap or recurring buy, from the question: the one number that stands
 * there, and only when everything around it is known to leave it as it is (`amounts.ts`).
 */
export function amountOfQuestion(question: string, words: string): { value: string; origin: { from: "ASKER"; span: Span } } | null {
  const found = plainAmount(question);
  const value = found === null || found.words !== words ? null : amountInWords(words);
  return found === null || value === null ? null : { value, origin: { from: "ASKER", span: found.span } };
}

/** Words of the question as a field value, or null when they do not stand there exactly once. */
export function fromWords<T>(question: string, words: string, read: (words: string) => T | null): { value: T; origin: { from: "ASKER"; span: Span } } | null {
  const found = locate(question, words);
  const value = found === null ? null : read(words);
  return found === null || value === null ? null : { value, origin: { from: "ASKER", span: found } };
}

/** The one person the question names by @username. None, or two: null. */
export function personOfQuestion(question: string): { value: string; origin: { from: "ASKER"; span: Span } } | null {
  const [first, second] = mentions(question).filter((m) => m.username !== "sync");
  return first === undefined || second !== undefined ? null : { value: first.username, origin: { from: "ASKER", span: first.span } };
}
