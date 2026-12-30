/**
 * Prices, limits and the booking rule, on whole nano-dollars (1 USD = 1 000 000 000). Read on the date below from
 * Anthropic's price page, before tax; token counts in any estimate are unmeasured.
 */
import { countSchema, parseShape } from "./base.ts";
import { z } from "zod";

export const PRICES_READ_ON = "2026-12-25";
export const PRICES_GOOD_FOR_DAYS = 90;
/** Whether somebody must look at the prices again. An unreadable time says yes. */
export const pricesAreOld = (now: number): boolean => !((now - Date.parse(PRICES_READ_ON)) / 86_400_000 <= PRICES_GOOD_FOR_DAYS);

export interface Price { readonly input: bigint; readonly cacheWrite5m: bigint; readonly cacheWrite1h: bigint; readonly cacheRead: bigint; readonly output: bigint }

/** Nano-dollars per token. A price of 2 USD per million tokens is 2 000. */
export const PRICES = {
  "claude-sonnet-5-6": { input: 2_000n, cacheWrite5m: 2_500n, cacheWrite1h: 4_000n, cacheRead: 100n, output: 10_000n },
  "claude-opus-5-6": { input: 4_000n, cacheWrite5m: 5_000n, cacheWrite1h: 8_000n, cacheRead: 200n, output: 20_000n },
  "claude-haiku-5-5": { input: 100n, cacheWrite5m: 125n, cacheWrite1h: 200n, cacheRead: 10n, output: 500n },
} as const satisfies Record<string, Price>;
export type PricedModel = keyof typeof PRICES;

/** The Haiku price holds up to this prompt size; above it the whole request uses `HAIKU_LONG_PRICE`. */
export const HAIKU_PRICE_PROMPT_TOKENS = 100_000;
/** Haiku 5.5 above `HAIKU_PRICE_PROMPT_TOKENS` (0.50 / 2.50 USD per million tokens; cache multipliers unchanged). */
export const HAIKU_LONG_PRICE: Price = { input: 500n, cacheWrite5m: 625n, cacheWrite1h: 1_000n, cacheRead: 50n, output: 2_500n };

const priceFor = (model: PricedModel, promptTokens: number): Price =>
  model === "claude-haiku-5-5" && promptTokens > HAIKU_PRICE_PROMPT_TOKENS ? HAIKU_LONG_PRICE : PRICES[model];

export const ROLES = {
  /** The dearest price any part of a reservation may assume is `reservedInput`. */
  TALK: { model: "claude-haiku-5-5", inputTokens: 24_000, outputTokens: 3_000, reservedInput: 200n },
  CRITIC: { model: "claude-sonnet-5-6", inputTokens: 12_000, outputTokens: 2_000, reservedInput: 4_000n },
  UNDERSTAND: { model: "claude-haiku-5-5", inputTokens: 24_000, outputTokens: 3_000, reservedInput: 200n },
} as const satisfies Record<string, { model: PricedModel; inputTokens: number; outputTokens: number; reservedInput: bigint }>;
export type Role = keyof typeof ROLES;
/** The only models a request may name. No other model is ever put in its place. */
export const ALLOWED_MODELS = [ROLES.TALK.model, ROLES.UNDERSTAND.model] as const;

/** Token counts read by the API from Anthropic's own reply. */
export const usageSchema = z.strictObject({
  input: countSchema, cacheWrite5m: countSchema, cacheWrite1h: countSchema, cacheRead: countSchema, output: countSchema,
});
export type Usage = z.infer<typeof usageSchema>;

export function priceOf(model: PricedModel, usage: Usage): bigint {
  const parsed = parseShape(usageSchema, usage);
  if (!parsed.ok || !Object.hasOwn(PRICES, model)) throw new RangeError("no price");
  const u = parsed.value;
  const p = priceFor(model, u.input + u.cacheWrite5m + u.cacheWrite1h + u.cacheRead);
  return BigInt(u.input) * p.input + BigInt(u.cacheWrite5m) * p.cacheWrite5m + BigInt(u.cacheWrite1h) * p.cacheWrite1h
    + BigInt(u.cacheRead) * p.cacheRead + BigInt(u.output) * p.output;
}

/** The worst case, held before a request is sent. */
export function reservationFor(role: Role): bigint {
  const r = ROLES[role];
  return BigInt(r.inputTokens) * r.reservedInput + BigInt(r.outputTokens) * PRICES[r.model].output;
}

/**
 * The most these exact bytes can cost. No token is smaller than a byte, whatever the script. We ask only for the
 * five-minute cache, for both the standing words and what follows them.
 */
export function worstCost(role: Role, sentBytes: number, standingBytes: number = sentBytes): bigint {
  if (!Number.isSafeInteger(sentBytes) || !Number.isSafeInteger(standingBytes) || standingBytes < 0 || sentBytes < standingBytes) throw new RangeError("size");
  const r = ROLES[role];
  const price = priceFor(r.model, sentBytes);
  return BigInt(sentBytes) * price.cacheWrite5m + BigInt(r.outputTokens) * price.output;
}

/** What is held for a request before it is sent: never less than its worst case. */
export function heldFor(role: Role, sentBytes: number, standingBytes?: number): bigint {
  const usual = reservationFor(role);
  const worst = worstCost(role, sentBytes, standingBytes);
  return worst > usual ? worst : usual;
}

/** The longest request whose hold still fits in what one question has left, or -1 when nothing fits. */
export function largestRequest(role: Role, standingBytes: number, spent: bigint): number {
  const budgetLeft = MONEY_LIMITS.QUESTION - spent;
  if (budgetLeft < heldFor(role, standingBytes, standingBytes)) return -1;
  const r = ROLES[role];
  const maxAt = (price: Price) => Number((budgetLeft - BigInt(r.outputTokens) * price.output) / price.cacheWrite5m);
  if (r.model === "claude-haiku-5-5") {
    // Above the threshold the whole request uses the higher price, leaving a gap where the threshold itself is the ceiling.
    const long = maxAt(HAIKU_LONG_PRICE);
    if (long > HAIKU_PRICE_PROMPT_TOKENS) return long;
    return Math.min(maxAt(PRICES[r.model]), HAIKU_PRICE_PROMPT_TOKENS);
  }
  return maxAt(PRICES[r.model]);
}

/** Two and a half bytes to a token, rounded up. An estimate, used only when Anthropic's counts never arrived. */
export const tokensForBytes = (bytes: number): number => Math.ceil((bytes * 2) / 5);

/** A request that was sent and brought no counts: its true size at the model's dearest input price, plus the output limit. */
export function uncertainCost(role: Role, sentBytes: number): bigint {
  if (!Number.isSafeInteger(sentBytes) || sentBytes < 0) throw new RangeError("size");
  const r = ROLES[role];
  const price = priceFor(r.model, sentBytes);
  return BigInt(tokensForBytes(sentBytes)) * price.cacheWrite1h + BigInt(r.outputTokens) * price.output;
}

export type Outcome =
  | { readonly kind: "NOTHING_SENT" }
  | { readonly kind: "COUNTED"; readonly usage: Usage }
  | { readonly kind: "NO_COUNTS"; readonly sentBytes: number };
export interface Booking { readonly state: "RELEASED" | "SETTLED" | "UNCERTAIN"; readonly spent: bigint }

export function book(role: Role, outcome: Outcome): Booking {
  switch (outcome.kind) {
    case "NOTHING_SENT": return { state: "RELEASED", spent: 0n };
    case "COUNTED": return { state: "SETTLED", spent: priceOf(ROLES[role].model, outcome.usage) };
    case "NO_COUNTS": return { state: "UNCERTAIN", spent: uncertainCost(role, outcome.sentBytes) };
  }
}

const USD = 1_000_000_000n;
export const MONEY_LIMITS = {
  QUESTION: USD / 5n,
  PERSON_DAY: USD / 2n,
  GROUP_DAY: USD,
  GROUP_MONTH: 5n * USD,
  ALL_DAY: 5n * USD,
  ALL_MONTH: 20n * USD,
  /** All new accounts together: a tenth of the day's limit. */
  NEW_ACCOUNTS_DAY: USD / 2n,
  TESTS_MONTH: 30n * USD,
} as const;
export type MoneyScope = keyof typeof MONEY_LIMITS;

/** The first limit that "spent plus open reservations plus this one" would pass, or null. A missing sum is refused. */
export function firstPassedLimit(held: Readonly<Partial<Record<MoneyScope, bigint>>>, scopes: readonly MoneyScope[], next: bigint): MoneyScope | null {
  return scopes.find((scope) => {
    const sum = held[scope];
    return typeof sum !== "bigint" || sum < 0n || next < 0n || sum + next > MONEY_LIMITS[scope];
  }) ?? null;
}
/** From this part of a group's or the day's limit on, answers are short. */
export const isNearLimit = (held: bigint, scope: MoneyScope): boolean => held * 5n >= MONEY_LIMITS[scope] * 4n;
