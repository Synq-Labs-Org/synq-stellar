/** Our own words for a field left empty, and for a form that opens empty. */
import type { AssistantDraft, DraftRuleField } from "@sync-stellar/schemas";
import type { ActionRead } from "@sync-stellar/assistant/words/drafting";

type Why<F> = F extends { readonly filled: false; readonly why: infer W } ? W : never;

export const RULE_EMPTY: Readonly<Record<NonNullable<DraftRuleField["why"]>, string>> = {
  DIFFERENT: "Different figures were written. Nothing was chosen for you.",
  UNSURE: "Something written holds a condition, a doubt or words Sync cannot read for certain, so nothing was filled.",
  ONLY_OTHERS: "Only others wrote a figure for this. Only your own words fill a field.",
  FRACTION: "Written as a share in words. Press the figure if that is what you mean.",
  NO_COIN: "The group holds two coins and none is named.",
  PERIOD: "The group's period is not the one that was written.",
  POOL: "There is not exactly one reviewed pool for this coin.",
  RANGE: "The figure is outside what a rule may be.",
  GONE: "A message about this can no longer be read, so nothing was filled.",
};

export const PERSON_EMPTY: Readonly<Record<Why<NonNullable<ActionRead["person"]>> | "NOT_KNOWN" | "NAME_CHANGED" | "GONE", string>> = {
  NOT_NAMED: "No @username is written. Choose the person.",
  SEVERAL: "More than one person is named. Choose one.",
  UNSURE: "Sync is not sure whom you mean. Choose the person.",
  NOT_KNOWN: "That username is no contact of yours and no member of this group.",
  NAME_CHANGED: "That username no longer belongs to the same person.",
  GONE: "Your question can no longer be read.",
};
export const COIN_EMPTY: Readonly<Record<Why<ActionRead["coin"]> | "GONE", string>> = {
  NOT_NAMED: "No coin is named. Choose it.",
  SEVERAL: "Two coins are named. Choose one.",
  UNSURE: "Sync is not sure of the coin. Choose it.",
  GONE: "Your question can no longer be read.",
};
export const AMOUNT_EMPTY: Readonly<Record<Why<ActionRead["amount"]> | "NO_BALANCE" | "GONE", string>> = {
  NOT_NAMED: "No amount is written.",
  UNSURE: "Sync is not sure of the amount. Type it.",
  NO_COIN: "No amount is filled without its coin.",
  PUBLIC_ALL: "Asked where the group can read it, so no balance is used. Type the amount.",
  NO_BALANCE: "There is no balance of this coin to fill in.",
  GONE: "Your question can no longer be read.",
};

type Gone = Extract<AssistantDraft, { status: "GONE" }>["reason"];
export const GONE_SENTENCES: Readonly<Record<Gone, string>> = {
  ENDED: "This has run out.",
  USED: "This has been used.",
  REPLACED: "You have asked for a newer form since.",
  RULES_CHANGED: "The group's rules have changed since this was made.",
  AI_OFF: "Sync's AI is off.",
  GROUP_OFF: "Sync's AI is off in this group.",
  SWITCHED_OFF: "Filling forms by asking is off.",
  WITHDRAWN: "This can no longer be used.",
};
