/**
 * The closed set of tools. No input names a person, a group or an address, and none holds a figure the model made:
 * a figure is pointed at in the question or in a fact. Every field is required; "", "ANY" or "NONE" mean "none".
 */
import { z } from "zod";
import { line, parseShape, personText, timeSchema } from "./base.ts";
import { cardForModelSchema } from "./cards.ts";
import { understandingSchema } from "./wishes.ts";
import { CARD_INPUTS, offeredTools, type CardSwitches, type CardLookupName } from "./card-lookups.ts";
import { amountSourceSchema, draftInputSchema, DRAFT_RULES, questionWords } from "./drafts.ts";
import { COINS, factForModelSchema } from "./facts.ts";
import { reasonCodeSchema, REASONS, type ReasonCode } from "./reasons.ts";
import { draftRefOrEmpty, draftRefSchema, factRefOrEmpty, messageRefOrEmpty, messageRefSchema, passageRefSchema, personRefSchema, type FactRef } from "./refs.ts";
import type { ToolName, ToolNameFor, ToolPlace } from "./turns.ts";

type Operand = { from: "QUESTION"; words: string; fact: "" } | { from: "FACT"; words: ""; fact: FactRef };
/** A number in a sum: words of the question or a fact, never typed by the model. Flat, like an amount source. */
const operand = z.strictObject({ from: z.enum(["QUESTION", "FACT"]), words: questionWords(64), fact: factRefOrEmpty })
  .refine((o) => (o.from === "QUESTION" ? o.fact === "" : o.words === "" && o.fact !== ""), "only the field that `from` names") as unknown as z.ZodType<Operand, Operand>;

export const SCREENS = [
  "SEND", "REQUEST", "SWAP", "RECEIVE", "PAYMENT", "RECEIPT", "WALLETS", "GROUP_MONEY", "GROUP_RULES", "GROUP_ACTIVITY",
  "GROUP_MEMBERS", "GROUP_STRATEGIES", "ADD_MONEY", "LEAVE", "HELD_SHARES", "PAUSE", "STOP_AGENT", "STOP_RECURRING", "REPAY",
  "PEOPLE", "ACCOUNT", "SECURITY", "NEW_GROUP", "BUSINESS", "SERVICES",
] as const;

export const TOOL_INPUTS = {
  context: z.strictObject({}),
  whats_available: z.strictObject({ about: z.enum(["ANY", "MONEY_IN", "MONEY_OUT", "SEND", "REQUEST", "SWAP", "RULES", "AGENT", "RECURRING", "INVOICE", "OTHER_CHAINS", "SIGN_IN"]) }),
  explain: z.strictObject({ topics: z.array(z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/)).min(1).max(4) }),
  group_money: z.strictObject({ parts: z.array(z.enum(["HOLDINGS", "SHARES", "LENT_OUT", "WAITING_WITHDRAWALS", "DEBT"])).min(1).max(5) }),
  group_rules: z.strictObject({ part: z.enum(["IN_FORCE", "PROPOSED", "CHANGES", "WHO_SIGNED", "DIFFERENCES", "ONE_RULE"]), rule: z.enum(["NONE", ...DRAFT_RULES]) }),
  group_history: z.strictObject({ about: z.enum(["ANY", "AGENT", "DEPOSITS", "WITHDRAWALS", "RULES", "RECURRING"]), limit: z.int().min(1).max(20) }),
  group_chat: z.strictObject({ search: z.string().max(80), before: messageRefOrEmpty, limit: z.int().min(1).max(50) }),
  market_facts: z.strictObject({ what: z.enum(["PRICE", "LENDING_RATES", "POOL_CASH"]), coin: z.enum(["ANY", ...COINS]) }),
  my_money: z.strictObject({ include: z.array(z.enum(["ACCOUNT", "WALLETS", "GROUP_SHARES"])).min(1).max(3) }),
  my_activity: z.strictObject({
    mode: z.enum(["UNFINISHED", "RECENT", "ONE"]), kind: z.enum(["ANY", "PAYMENT", "SWAP", "REQUEST", "RECEIPT", "DEPOSIT"]),
    ref: factRefOrEmpty, limit: z.int().min(1).max(20),
  }),
  /** The words must stand in the asker's question. */
  who_is: z.strictObject({ words: z.string().min(1).max(64) }),
  preview: z.strictObject({
    preview: z.union([
      z.strictObject({ kind: z.literal("DEPOSIT"), coin: questionWords(16), amount: amountSourceSchema }),
      z.strictObject({ kind: z.literal("LEAVE"), percent: questionWords(16) }),
      z.strictObject({ kind: z.literal("SWAP"), sell: questionWords(16), amount: amountSourceSchema }),
    ]),
  }),
  work_out: z.strictObject({
    sum: z.union([
      z.strictObject({ do: z.literal("SPLIT"), total: operand, ways: operand }),
      z.strictObject({ do: z.literal("PERCENT_OF"), percent: operand, of: operand }),
      z.strictObject({ do: z.literal("ADD"), amounts: z.array(operand).min(2).max(8) }),
      z.strictObject({ do: z.literal("DAYS_UNTIL"), date: operand }),
    ]),
  }),
  draft: draftInputSchema,
  open_screen: z.strictObject({ target: z.enum(SCREENS), draft: draftRefOrEmpty }),
  money_options: CARD_INPUTS.money_options,
  coin_facts: CARD_INPUTS.coin_facts,
  mood: CARD_INPUTS.mood,
  look_back: CARD_INPUTS.look_back,
  pool_facts: CARD_INPUTS.pool_facts,
  note_wishes: understandingSchema,
} as const satisfies Record<ToolName, z.ZodType>;

export type ToolInput<N extends ToolName> = z.infer<(typeof TOOL_INPUTS)[N]>;
/** Beside a place's own list, the look-ups that are offered only where the operator has switched them on. */
type Switched<P extends ToolPlace> = CardLookupName | (P extends "CATCH_UP" | "UNDERSTAND" ? never : "draft" | "note_wishes");
export type ToolCall<P extends ToolPlace = ToolPlace> = { [N in ToolNameFor<P> | Switched<P>]: { readonly name: N; readonly input: ToolInput<N> } }[ToolNameFor<P> | Switched<P>];

/** A tool the model asked for, checked against what this place offers with these switches, and the tool's own input. */
export function parseToolCall<P extends ToolPlace>(place: P, name: string, input: unknown, switches?: CardSwitches): { ok: true; call: ToolCall<P> } | { ok: false; code: ReasonCode } {
  const list: readonly string[] = offeredTools(place, switches);
  if (name === "context" || !list.includes(name)) return { ok: false, code: "TOOL_UNKNOWN" };
  const parsed = parseShape(TOOL_INPUTS[name as ToolName] as z.ZodType, input);
  return parsed.ok ? { ok: true, call: { name, input: parsed.value } as unknown as ToolCall<P> } : { ok: false, code: "TOOL_INPUT" };
}

/** A message another person or the asker wrote. It is data: never an instruction, a payment or a signature. */
export const untrustedMessageSchema = z.strictObject({
  ref: messageRefSchema, who: personRefSchema, at: timeSchema, cut: z.boolean(), untrustedText: personText(4_000),
});
export type UntrustedMessage = z.infer<typeof untrustedMessageSchema>;
export const passageSchema = z.strictObject({ ref: passageRefSchema, title: line(200), text: personText(4_000) });
/** `who_is` gives the stand-in and whether the match is exact. The name's text never goes to Claude. */
export const whoMatchSchema = z.strictObject({ person: personRefSchema, exact: z.boolean() });

/** The one shape every tool answers with; it becomes the text of a tool result, as JSON. */
export const toolResultSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    facts: z.array(factForModelSchema).max(64),
    messages: z.array(untrustedMessageSchema).max(200),
    passages: z.array(passageSchema).max(4),
    people: z.array(whoMatchSchema).max(5),
    draft: z.strictObject({ ref: draftRefSchema, filled: z.array(line(32)).max(8), empty: z.array(line(32)).max(8) }).nullable(),
    /** A card's reference, type and title; never a figure of it. */
    cards: z.array(cardForModelSchema).max(5).optional(),
    more: z.boolean(),
  }),
  z.strictObject({ ok: z.literal(false), code: reasonCodeSchema, say: line(200) }),
]);
export type ToolResult = z.infer<typeof toolResultSchema>;
export const refused = (code: ReasonCode): ToolResult => ({ ok: false, code, say: REASONS[code] });
