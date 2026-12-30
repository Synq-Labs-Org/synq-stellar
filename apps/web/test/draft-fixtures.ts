/**
 * Made-up drafts, as `GET /v1/assistant/drafts/:ref` answers them, for tests and stories. Each is read by the schema the
 * server itself answers through, so none of them can show a state the server cannot send.
 */
import { assistantDraftSchema, type AssistantDraft, type DraftRuleChange, type DraftRuleField, type DraftSaid } from "@sync-stellar/schemas";

export const REF = "0d0f0000-1111-4111-8111-000000000001";
export const ENDS = "2026-12-26T12:15:00.000Z";
export const SAID_AT = "2026-12-24T09:00:00.000Z";

const read = <T extends AssistantDraft>(draft: T): T => assistantDraftSchema.parse(draft) as T;
type Open<K> = Extract<AssistantDraft, { status: "OPEN"; kind: K }>;
type Action = Open<"PAYMENT">;

export const coinFilled = (asset: "USDC" | "XLM" = "USDC", words: string = asset) => ({ filled: true, asset, words }) as const;
export const amountFilled = (atoms = "120000000", words = "12") => ({ filled: true, atoms, words, source: "WORDS", readAt: null }) as const;
export const personFilled = (userId: string, username = "ravi", over: Record<string, unknown> = {}): Action["person"] =>
  ({ filled: true, userId, username, name: "Ravi Example", photo: null, words: `@${username}`, lastPaidAt: null, ...over });

export const PERSON_SENTENCE = "No @username is written. Choose the person.";
export const AMOUNT_SENTENCE = "No amount is written.";
export const COIN_SENTENCE = "No coin is named. Choose it.";

export function payment(person: Action["person"], over: Partial<Action> = {}, groupId: string | null = null): Action {
  return read({ status: "OPEN", ref: REF, endsAt: ENDS, kind: "PAYMENT", groupId, question: "send 12 USDC to @ravi", coin: coinFilled(), amount: amountFilled(), person, ...over });
}
export function request(person: Action["person"], over: Partial<Open<"REQUEST">> = {}): Open<"REQUEST"> {
  return read({ status: "OPEN", ref: REF, endsAt: ENDS, kind: "REQUEST", groupId: null, question: "ask @ravi for 12 USDC", coin: coinFilled(), amount: amountFilled(), person, ...over });
}
export function deposit(groupId: string, over: Partial<Open<"DEPOSIT">> = {}): Open<"DEPOSIT"> {
  return read({ status: "OPEN", ref: REF, endsAt: ENDS, kind: "DEPOSIT", groupId, question: "put 50 USDC in the group", coin: coinFilled(), amount: amountFilled("500000000", "50"), ...over });
}

export const said = (words: string, offer: DraftRuleChange | null = null, over: Partial<DraftSaid> = {}): DraftSaid =>
  ({ who: "YOU", name: "Ada Example", at: SAID_AT, words, offer, same: false, ...over });
export const keep = (bps: number, coin: "USDC" | "XLM" = "USDC"): DraftRuleChange => ({ from: "message", rule: "minLiquidBps", coin, bps });
export const ruleField = (change: DraftRuleChange, words: DraftSaid[], over: Partial<DraftRuleField> = {}): DraftRuleField => ({
  rule: change.rule, coin: "coin" in change ? change.coin : null, pool: "pool" in change ? change.pool : null,
  filled: true, why: null, sentence: null, said: words, ...over,
});
export function rules(groupId: string, rulesHash: string | null, fields: DraftRuleField[], changes: DraftRuleChange[], byHand: string[] = []): Open<"RULES"> {
  return read({ status: "OPEN", ref: REF, endsAt: ENDS, kind: "RULES", groupId, rulesHash, read: { messages: 3, since: SAID_AT }, changes, fields, byHand });
}
export const gone = (kind: "PAYMENT" | "REQUEST" | "DEPOSIT" | "RULES", groupId: string | null, sentence = "This has been used.", reason: "USED" | "ENDED" | "RULES_CHANGED" = "USED"): AssistantDraft =>
  read({ status: "GONE", ref: REF, kind, groupId, reason, sentence });
