/**
 * The look-ups that answer with a card. The model picks one and says which words of the question it means; code finds
 * and reads them. None of them takes a figure, a fact or a name of anybody. Each is behind a switch that is off, and
 * none stands in TOOL_LISTS yet.
 */
import { z } from "zod";
import { plain } from "../words/index.ts";
import { parseShape } from "./base.ts";
import { PERCENT_FORM, type CardType } from "./cards.ts";
import { claudeSchema } from "./claude-schema.ts";
import { amountInWords, coinInWords } from "./drafts.ts";
import { COINS, type Coin } from "./facts.ts";
import type { ReasonCode } from "./reasons.ts";
import { TOOL_LISTS, TOOL_NAMES, type ToolName, type ToolPlace } from "./turns.ts";
import { locate, type Span } from "./words.ts";

export const CARD_LOOKUPS = ["money_options", "coin_facts", "mood", "look_back", "pool_facts"] as const;
export type CardLookupName = (typeof CARD_LOOKUPS)[number];
/** `draft`: filling a form (`draft_rules` or `draft_actions`), which is no look-up and is offered in the same way. */
export type CardSwitches = Readonly<Record<CardLookupName, boolean>> & { readonly draft?: boolean; readonly wishes?: boolean };
/** Off until the look-ups are built and attacked. */
export const CARD_SWITCHES: CardSwitches = { money_options: false, coin_facts: false, mood: false, look_back: false, pool_facts: false };

const LOOKUP_PLACES: Readonly<Record<CardLookupName, readonly ToolPlace[]>> = {
  money_options: ["GROUP", "PRIVATE_ABOUT_GROUP"],
  coin_facts: ["GROUP", "PRIVATE_ABOUT_GROUP", "PRIVATE"],
  mood: ["GROUP", "PRIVATE_ABOUT_GROUP", "PRIVATE"],
  look_back: ["GROUP", "PRIVATE_ABOUT_GROUP", "PRIVATE"],
  pool_facts: ["GROUP", "PRIVATE_ABOUT_GROUP", "PRIVATE"],
};
export const cardLookupsFor = (place: ToolPlace, switches: CardSwitches = CARD_SWITCHES): CardLookupName[] =>
  CARD_LOOKUPS.filter((name) => switches[name] && LOOKUP_PLACES[name].includes(place));

const CARD_OF: Readonly<Record<CardLookupName, CardType>> = { money_options: "OPTIONS", coin_facts: "COIN", mood: "MOOD", look_back: "LOOK_BACK", pool_facts: "POOL" };
/** The mood stands beside no option and no form: whichever was looked up first stays, the other is refused. */
export const mayAddCard = (have: readonly CardType[], type: CardType): boolean =>
  !(type === "MOOD" && have.some((other) => other === "OPTIONS" || other === "DRAFT")) && !((type === "OPTIONS" || type === "DRAFT") && have.includes("MOOD"));

/** Which pool is meant, as the model may say it: a closed list, so that no words of its own stand here. */
const POOL_CHOICES = { LENDING: "lending", SWAP: "swap", BOTH: "ours", ADDRESS_1: "address 1", ADDRESS_2: "address 2" } as const;
type PoolChoice = keyof typeof POOL_CHOICES;
/** Words of the question, or "NONE". */
const words = z.string().min(1).max(64);
export const CARD_INPUTS = {
  money_options: z.strictObject({ coin: z.enum(COINS), days: words, cash: words }),
  coin_facts: z.strictObject({ coin: words }),
  mood: z.strictObject({}),
  look_back: z.strictObject({ what: z.enum(["KEEP_CASH", "HOW_BAD"]), coin: z.enum(COINS), amount: words, share: words, span: words }),
  // `amount` and `move` are read only for a loss, so that nothing said there can refuse the rest.
  pool_facts: z.strictObject({
    pools: z.array(z.enum(Object.keys(POOL_CHOICES) as [PoolChoice, ...PoolChoice[]])).min(1).max(2),
    what: z.enum(["ALL", "LOSS"]), amount: z.string().max(64), move: z.string().max(64),
  }),
} as const satisfies Record<CardLookupName, z.ZodType>;

/** What the operator has switched on. Everything is off unless named. */
export interface Lookups {
  readonly cards: CardSwitches;
  /** Which forms may be filled by asking; nothing when left out. */
  readonly drafts?: { readonly rules: boolean; readonly actions: boolean } | undefined;
  /** The test pool's rate and cash for coin groups, in `market_facts`. */
  readonly coinMarket: boolean;
}
export const NO_LOOKUPS: Lookups = { cards: CARD_SWITCHES, coinMarket: false };

const DRAFT_PLACES: readonly ToolPlace[] = ["GROUP", "PRIVATE_ABOUT_GROUP", "PRIVATE"];
/** Where a turn reads members' messages. */
const WISH_PLACES: readonly ToolPlace[] = ["GROUP", "PRIVATE_ABOUT_GROUP"];

/** The whole list of a place: the fixed one, and the card look-ups that are built and switched on there. */
export const offeredTools = (place: ToolPlace, switches: CardSwitches = CARD_SWITCHES): readonly ToolName[] => {
  const built: ToolName[] = cardLookupsFor(place, switches).filter((name): name is CardLookupName & ToolName => (TOOL_NAMES as readonly string[]).includes(name));
  if (switches.draft && DRAFT_PLACES.includes(place)) built.push("draft");
  if (switches.wishes && WISH_PLACES.includes(place)) built.push("note_wishes");
  return built.length === 0 ? TOOL_LISTS[place] : [...TOOL_LISTS[place], ...built];
};

export const CARD_DESCRIPTIONS: Readonly<Record<CardLookupName, string>> = {
  money_options: "A card of ways to keep or lend this group's test money. days, cash (share to keep in cash): words of the question, or NONE.",
  coin_facts: "A card on one coin on the real market: issuer, price, swings, who has power over it. coin: words of the question.",
  mood: "A card with the published fear and greed figure. Only when the question asks about the mood.",
  look_back: "A card of what happened before: KEEP_CASH or HOW_BAD. amount, share: words of the question, or NONE. span: words, ONE_YEAR or ALL.",
  pool_facts: "A card on up to two pools: state, free cash, cushion, rate, who can change it, or loss. pools: the one asked about, or BOTH; ADDRESS_1, ADDRESS_2 mean address 1, address 2 of the question. what: ALL, or LOSS from price moves. amount, move: for LOSS, words of the question; else NONE, HALF.",
};
export const cardLookupDefinitions = (names: readonly CardLookupName[]) =>
  names.map((name) => ({ name, description: CARD_DESCRIPTIONS[name], input_schema: claudeSchema(CARD_INPUTS[name]) }));

/** In the languages of `words/lists.ts`, in that file's plain form. NOT CHECKED BY A NATIVE SPEAKER beyond English. */
const MOOD_WORDS = [
  "mood", "fear", "fearful", "greed", "greedy", "sentiment",
  "animo", "miedo", "codicia", "sentimiento",
  "humor", "medo", "ganancia", "sentimento",
  // "l'humeur" reads as "lhumeur" in the plain form.
  "[ld]?humeur", "peur", "[ld]?avidite", "cupidite",
  "मूड", "डर", "लालच", "भावना",
  "மனநிலை", "பயம்", "பேராசை",
  "مزاج", "خوف", "طمع",
  "suasana hati", "takut", "serakah", "sentimen",
];
const MOOD = new RegExp(`(?<= )(?:${MOOD_WORDS.join("|")})(?= )`, "u");
/** Whether the asker's own question speaks of the mood. */
export const asksMood = (question: string): boolean => MOOD.test(` ${plain(question)} `);

/** What may follow a share for it to be a share of cash. Anything else, such as "lent" or "in the pool", reads nothing. */
const OF_CASH = /^ (?:(?:of (?:it|that|the money|our money|the usdc|the xlm|our usdc|our xlm) )?(?:in |as )?cash)(?![\p{L}\p{M}\p{N}_])/iu;

/**
 * The share to keep in cash, in hundredths of a percent, from a percent form of the question that speaks of cash.
 * A bare number, "half" or a share of anything else gives nothing.
 */
export function percentOfCash(question: string, said: string): number | null {
  const found: Span | null = PERCENT_FORM.test(said) ? locate(question, said) : null;
  if (found === null || !OF_CASH.test(question.slice(found.end))) return null;
  const [whole, part = ""] = /^[0-9]+(?:\.[0-9]+)?/.exec(said)![0].split(".");
  const bps = Number.parseInt(whole!, 10) * 100 + Number.parseInt(part.padEnd(2, "0"), 10);
  return bps <= 10_000 ? bps : null;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAY_MS = 86_400_000;
const MOST_DAYS = 3_650;

/** "45 days", "2 weeks" or "until March" (the first of the next March). Anything else gives nothing. */
export function daysInWords(said: string, now: string): number | null {
  const counted = /^([1-9][0-9]{0,4}) (day|days|week|weeks)$/i.exec(said);
  const until = /^until ([a-z]+)$/i.exec(said);
  let days: number;
  if (counted) days = Number.parseInt(counted[1]!, 10) * (counted[2]!.toLowerCase().startsWith("week") ? 7 : 1);
  else if (until) {
    const month = MONTHS.indexOf(until[1]!.toLowerCase());
    const today = new Date(now);
    if (month === -1 || Number.isNaN(today.getTime())) return null;
    const from = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    const year = today.getUTCFullYear() + (month > today.getUTCMonth() ? 0 : 1);
    days = (Date.UTC(year, month, 1) - from) / DAY_MS;
  } else return null;
  return days >= 1 && days <= MOST_DAYS ? days : null;
}

export interface CashShare { readonly bps: number; readonly words: string }
export interface AmountWords { readonly atoms: string; readonly coin: Coin | null; readonly words: string }
export type CardRead =
  | { readonly name: "money_options"; readonly coin: Coin; readonly days: { readonly days: number; readonly words: string | null }; readonly cash: CashShare | null }
  | { readonly name: "coin_facts"; readonly coin: string }
  | { readonly name: "mood" }
  | {
    readonly name: "look_back"; readonly what: "KEEP_CASH" | "HOW_BAD"; readonly coin: Coin;
    /** Null: 100. */
    readonly amount: AmountWords | null; readonly share: CashShare | null;
    /** Null days: everything Sync has. */
    readonly span: { readonly days: number | null; readonly words: string };
  }
  | {
    readonly name: "pool_facts";
    readonly pools: readonly string[];
    readonly what: "ALL" | "LOSS";
    readonly amount: AmountWords | null;
    readonly move: string;
  };
export type CardReadResult = { readonly ok: true; readonly read: CardRead } | { readonly ok: false; readonly code: ReasonCode };

export interface CardAsk {
  readonly question: string;
  readonly now: string;
  readonly place: ToolPlace;
  readonly switches?: CardSwitches | undefined;
  /** The card types already made in this turn. */
  readonly have?: readonly CardType[] | undefined;
}

/** Days shown when the asker names none. */
export const DEFAULT_DAYS = 30;

class Refused extends Error {
  readonly code: ReasonCode;
  constructor(code: ReasonCode) {
    super(code);
    this.code = code;
  }
}

/** Checks a look-up the model asked for and reads the asker's words. Nothing is looked up here. */
export function readCardLookup(name: CardLookupName, input: unknown, ask: CardAsk): CardReadResult {
  if (!cardLookupsFor(ask.place, ask.switches).includes(name)) return { ok: false, code: "TOOL_UNKNOWN" };
  const parsed = parseShape(CARD_INPUTS[name] as z.ZodType, input);
  if (!parsed.ok) return { ok: false, code: "TOOL_INPUT" };
  if (!mayAddCard(ask.have ?? [], CARD_OF[name])) return { ok: false, code: "NOT_OFFERED" };
  /** The words must stand in the question once, and then be readable. */
  const of = <T>(said: string, value: (said: string) => T | null): T => {
    if (locate(ask.question, said) === null) throw new Refused("NOT_YOUR_WORDS");
    const found = value(said);
    if (found === null) throw new Refused("OUT_OF_RANGE");
    return found;
  };
  const optional = <T>(said: string, value: (said: string) => T | null): T | null => (said === "NONE" ? null : of(said, value));
  const share = (said: string): CashShare | null => {
    const bps = percentOfCash(ask.question, said);
    return bps === null ? null : { bps, words: said };
  };
  const amount = (said: string): AmountWords | null => {
    const [, number, coin] = /^([0-9]+(?:\.[0-9]+)?)(?: ([A-Za-z]+))?$/.exec(said) ?? [];
    const named = coin === undefined ? null : coinInWords(coin);
    const atoms = number === undefined || (coin !== undefined && named === null) ? null : amountInWords(number);
    // A number that is a percent is no amount.
    const percent = /^ ?(?:%|percent\b|per cent\b)/i.test(ask.question.slice(ask.question.indexOf(said) + said.length));
    return atoms === null || percent ? null : { atoms, coin: named, words: said };
  };
  try {
    switch (name) {
      case "money_options": {
        const i = parsed.value as z.infer<(typeof CARD_INPUTS)["money_options"]>;
        const days = optional(i.days, (said) => {
          const found = daysInWords(said, ask.now);
          return found === null ? null : { days: found, words: said };
        });
        return { ok: true, read: { name, coin: i.coin, days: days ?? { days: DEFAULT_DAYS, words: null }, cash: optional(i.cash, share) } };
      }
      case "coin_facts": {
        const i = parsed.value as z.infer<(typeof CARD_INPUTS)["coin_facts"]>;
        return { ok: true, read: { name, coin: of(i.coin, (said) => said) } };
      }
      case "mood":
        return asksMood(ask.question) ? { ok: true, read: { name } } : { ok: false, code: "NOT_YOUR_WORDS" };
      case "look_back": {
        const i = parsed.value as z.infer<(typeof CARD_INPUTS)["look_back"]>;
        const span = i.span === "ONE_YEAR" ? { days: 365, words: i.span } : i.span === "ALL" ? { days: null, words: i.span }
          : of(i.span, (said) => {
            // "in the last 90 days" and "90 days" mean the same; "until March" is not a time gone by.
            const time = said.replace(/^(?:(?:in|over|for|during) )?(?:the )?(?:last|past) /i, "");
            const found = daysInWords(time, ask.now);
            return found === null || /^until/i.test(time) ? null : { days: found, words: said };
          });
        return { ok: true, read: { name, what: i.what, coin: i.coin, amount: optional(i.amount, amount), share: optional(i.share, share), span } };
      }
      case "pool_facts": {
        const i = parsed.value as z.infer<(typeof CARD_INPUTS)["pool_facts"]>;
        const pools = i.pools.map((choice) => POOL_CHOICES[choice]);
        if (i.what === "ALL") return { ok: true, read: { name, pools, what: i.what, amount: null, move: "HALF" } };
        // No move said is the one the card assumes.
        const move = i.move === "HALF" || i.move === "NONE" ? "HALF" : of(i.move, (said) => said);
        let said = optional(i.amount, amount);
        // The coin is the asker's: a number passed without the coin that stands right after it still has that coin.
        if (said && said.coin === null) {
          const next = /^ ?([A-Za-z]+)/.exec(ask.question.slice(locate(ask.question, said.words)!.end))?.[1];
          const coin = next === undefined ? null : /^lumens?$/i.test(next) ? "XLM" : coinInWords(next);
          if (coin) said = { ...said, coin };
        }
        return { ok: true, read: { name, pools, what: i.what, amount: said, move } };
      }
    }
  } catch (error) {
    if (error instanceof Refused) return { ok: false, code: error.code };
    throw error;
  }
}
