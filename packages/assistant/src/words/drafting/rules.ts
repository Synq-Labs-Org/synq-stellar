/**
 * Rules from the chat, read by code. Two readers, and they are not equals:
 *
 * - `statedRules` may FILL a field. It understands a message from its first letter to its last, in plain English, or
 *   gives nothing at all. Only the asker's own message read this way fills anything.
 * - `touchedRules` only ever EMPTIES a field. Whatever else speaks of the same rule, in any language of the word
 *   lists, keeps the field empty and is shown beside it, so that a person decides and not this code.
 */
import type { DraftRule, DraftRuleChange, DraftRuleField } from "@sync-stellar/schemas";
import { stripUnseen } from "../../clean/index.ts";
import type { Coin } from "../../shapes/facts.ts";
import { plain } from "../index.ts";
import {
  AGENT, anyOf, ASKING, AT_ONCE, CASH, CONDITION, DAYS_SAID, doubtfulWords, HALF, IN_TOTAL, MONEY_WORDS, NEGATION,
  NUMBER_WORDS, OTHER_FRACTION, PERCENT_SAID, PERIOD, POOLED, QUARTER, REPORTED, REVISE,
} from "./lists.ts";

export interface RuleSaid {
  /** Null for a private question, which is no message of the chat. */
  readonly messageId: string | null;
  readonly author: string;
  readonly at: string;
  readonly text: string;
}
export interface RulesContext {
  readonly asker: string;
  /** The coins the group holds. */
  readonly coins: readonly Coin[];
  /** Of the rules in force, or of the form where there are none. */
  readonly periodSeconds: number;
  /** The one reviewed pool of a coin; null or absent where there is not exactly one. */
  readonly pools: Readonly<Partial<Record<Coin, string | null>>>;
}
export type RuleEmpty = NonNullable<DraftRuleField["why"]>;
export interface RuleFigure {
  readonly messageId: string | null;
  readonly who: "YOU" | "MEMBER";
  readonly author: string;
  readonly at: string;
  readonly words: string;
  readonly offer: DraftRuleChange | null;
  readonly same: boolean;
}
export interface RuleField {
  readonly rule: DraftRule;
  readonly coin: Coin | null;
  readonly pool: string | null;
  /** The value that fills the field; null leaves it as it is in force. */
  readonly change: DraftRuleChange | null;
  readonly why: RuleEmpty | null;
  readonly said: readonly RuleFigure[];
}

const RULES: readonly DraftRule[] = ["minLiquidBps", "poolShareBps", "maxAction", "maxPeriodSpend", "agentBudget", "agentDays"];
const PERCENT_RULES: readonly DraftRule[] = ["minLiquidBps", "poolShareBps"];
const AMOUNT_RULES: readonly DraftRule[] = ["maxAction", "maxPeriodSpend", "agentBudget"];
const MOST_DAYS = 365;
const DAY = 86_400;

/* ---- the reader that may fill ---- */

interface Stated {
  readonly rule: DraftRule;
  readonly coin: Coin | null;
  /** Bps, atoms or days. */
  readonly value: bigint;
  readonly every: "DAY" | "WEEK" | null;
}

const PCT = "(?<n>\\d{1,3}(?:\\.\\d{1,2})?) ?(?:%|percent|per cent)";
const AMT = "(?<n>(?:0|[1-9]\\d{0,11})(?:\\.\\d{1,7})?) ?(?<c>usdc|xlm)";
const OF = "(?: of (?:(?:the|our) )?(?:(?<c>usdc|xlm)|money|funds|pot))?";
const AT_MOST = "at most|no more than|not more than|up to|maximum of|a maximum of|maximum|max|a limit of|limit of";
const IS = "(?: (?:to|at|is|=|:))? ?";

interface Template { readonly re: RegExp; readonly read: (g: Record<string, string | undefined>) => Stated | null }
const template = (pattern: string, read: Template["read"]): Template => ({ re: new RegExp(`^${pattern}$`), read });

const hundredths = (n: string): bigint => {
  const [whole, part = ""] = n.split(".");
  return BigInt(whole!) * 100n + BigInt(part.padEnd(2, "0"));
};
const atomsOf = (n: string): bigint => {
  const [whole, part = ""] = n.split(".");
  return BigInt(whole! + part.padEnd(7, "0"));
};
const coinOf = (...said: (string | undefined)[]): Coin | null | undefined => {
  const named = [...new Set(said.filter((c): c is string => c !== undefined))];
  return named.length > 1 ? undefined : named.length === 0 ? null : (named[0]!.toUpperCase() as Coin);
};
/** Undefined where two coins are named. */
const percent = (rule: DraftRule) => (g: Record<string, string | undefined>): Stated | null => {
  const coin = coinOf(g.c, g.c2);
  return coin === undefined ? null : { rule, coin, value: hundredths(g.n!), every: null };
};
const amount = (rule: DraftRule, every: Stated["every"] = null) => (g: Record<string, string | undefined>): Stated => ({
  rule, coin: g.c!.toUpperCase() as Coin, value: atomsOf(g.n!), every,
});
/** An amount wish needs something that makes it a limit: the agent, a verb of the agent's, or "at most". */
const limit = (rule: DraftRule, ending: string, every: Stated["every"] = null): Template => template(
  `(?<s>(?:the )?agent (?:may|can|should|must) )?(?<v>(?:spend|move|use|lend) )?(?<b>(?:${AT_MOST}) )?${AMT} (?:${ending})`,
  (g) => (g.s ?? g.v ?? g.b) === undefined ? null : amount(rule, every)(g));
const days = (g: Record<string, string | undefined>): Stated => ({ rule: "agentDays", coin: null, value: BigInt(g.n!), every: null });

const TEMPLATES: readonly Template[] = [
  template(`(?:(?:keep|hold|leave|put) )?(?:(?:at least|a minimum of|minimum|min|no less than) )?${PCT}${OF}(?: (?:in|as))?(?: (?<c2>usdc|xlm))? (?:cash|liquid)(?: (?:at all times|always))?`, percent("minLiquidBps")),
  template(`(?:set )?(?:the )?(?:(?<c>usdc|xlm) )?cash (?:floor|share|minimum)${IS}${PCT}`, percent("minLiquidBps")),
  template(`(?:(?:lend|put) )?(?:(?:${AT_MOST}) )?${PCT}${OF}(?: (?<c2>usdc|xlm))? (?:in|into|to|in to) (?:the )?(?:reviewed )?(?:lending )?pool`, percent("poolShareBps")),
  template(`lend (?:${AT_MOST}) ${PCT}${OF}`, percent("poolShareBps")),
  template(`(?:set )?(?:the )?(?:(?<c>usdc|xlm) )?pool (?:share|limit|cap)${IS}${PCT}`, percent("poolShareBps")),
  limit("maxAction", "at once|at a time|per move|in one move|per action|each time|per transaction|in one go"),
  limit("maxPeriodSpend", "a day|per day|each day|every day|daily", "DAY"),
  limit("maxPeriodSpend", "a week|per week|each week|every week|weekly", "WEEK"),
  limit("maxPeriodSpend", "per period|each period|a period|every period"),
  limit("agentBudget", "in total|total|altogether|in all|overall"),
  template(`(?:set )?(?:the )?(?:at once|one move|per move) (?:limit|cap|maximum)${IS}${AMT}`, amount("maxAction")),
  template(`(?:set )?(?:the )?daily (?:limit|cap|maximum)${IS}${AMT}`, amount("maxPeriodSpend", "DAY")),
  template(`(?:set )?(?:the )?weekly (?:limit|cap|maximum)${IS}${AMT}`, amount("maxPeriodSpend", "WEEK")),
  template(`(?:set )?(?:the )?period (?:limit|cap|maximum)${IS}${AMT}`, amount("maxPeriodSpend")),
  template(`(?:set )?(?:the )?total (?:limit|cap|maximum)${IS}${AMT}`, amount("agentBudget")),
  template(`(?:(?:let )?(?:the )?agent|let it)(?: (?:may|can|should|must))? (?:act|work|run)(?: for)?(?: (?:${AT_MOST}))? (?<n>\\d{1,3}) days`, days),
  template(`(?:set )?(?:the )?agent days${IS}(?<n>\\d{1,3})`, days),
  template("(?:the )?agent (?:for )?(?:(?:at most|up to) )?(?<n>\\d{1,3}) days", days),
];

const OPENERS = /^(?:(?:ok|okay|so|yes|yeah|hey|hi|guys|all|always|please|pls|agreed|i agree|i think|i'd say|i say|i would say|i vote|my vote is|my vote:|we should|we must|let's|lets|let us|i want to|i want us to|we want to|i'd like to|i'd like us to|i would like to)(?:[,:]? +|[,:] *))+/;
const FILLER = /^(?:|ok|okay|yes|yeah|hey|hi|guys|all|please|pls|thanks|thank you|i agree|agreed|sounds good|i think so|i think|me too)$/;
const SUFFIX = /(?: +(?:please|pls|sounds good|is good|is fine|works for me|for me|\+1|guys))+$/;
const TO_SYNC = /^\s*@sync(?![a-z0-9_])[\s,:]*/;
/** "Write the rules we talked about", which asks for a draft and wishes for nothing itself. */
const COMMAND = /^(?:(?:hey|hi|ok|okay|please|pls|now|can you|could you|would you|will you),? +)*(?:write|draft|make|set|change|update|fill in|fill|prepare|put|propose)(?: up| down)?(?: (?:the|our|a|some|these|those|new|group))* rules?(?: form)?(?: (?:that )?we (?:talked about|discussed|agreed(?: on)?|said|mentioned))?(?: (?:in|from) (?:the )?chat)?(?: *[:,–—-] *| +to +| *[.!?]* *$|[.] +)/;
const CLAUSES = /[.!;]+(?=\s|$)|\n+|(?<!\d),\s+|,\s+(?!\d{3}(?!\d))| +and +| +& +/;

/** What the whole message wishes for, or null when any part of it is not understood. */
export function statedRules(text: string): readonly Stated[] | null {
  // Only plain characters: a look-alike digit, a hidden mark or another script is not read.
  if (/[^\x20-\x7e\n\t’–—]/.test(text)) return null;
  const said = text.toLowerCase().replace(/’/g, "'").replace(/[ \t]+/g, " ").trim().replace(TO_SYNC, "").replace(COMMAND, "");
  const out: Stated[] = [];
  for (const clause of said.split(CLAUSES)) {
    const rest = clause.trim().replace(/[.!]+$/, "").replace(OPENERS, "").replace(SUFFIX, "").trim();
    if (FILLER.test(rest)) continue;
    let found: Stated | null = null;
    for (const { re, read } of TEMPLATES) {
      const groups = re.exec(rest)?.groups;
      found = groups ? read(groups) : null;
      if (found) break;
    }
    if (!found) return null;
    out.push(found);
  }
  return out;
}

/* ---- the reader that only empties ---- */

interface Touch {
  readonly rules: readonly DraftRule[];
  /** Null: whichever coin. */
  readonly coin: Coin | null;
  /** The one figure the words name, offered as a button; null where they name no single one. */
  readonly offer: (rule: DraftRule) => bigint | null;
  readonly fraction: boolean;
}

const MORE = "more than|over|above|exceeding|beyond";
const LESS = "less than|under|below";
const UPPER_BOUND = new RegExp(`(?<![a-z])(?:at most|(?:no|not) (?:${MORE})|up to|max|maximum|(?<!(?:no|not) )(?:${LESS}))(?![a-z])`);
const LOWER_BOUND = new RegExp(`(?<![a-z])(?:at least|(?:no|not) (?:${LESS})|min|minimum|(?<!(?:no|not) )(?:${MORE}))(?![a-z])`);

const DAY_SAID = /(?<![a-z])(?:day|daily)(?![a-z])/;
const WEEK_SAID = /(?<![a-z])(?:week|weekly)(?![a-z])/;
const OTHER_PERIOD_SAID = /(?<![a-z])(?:hours?|hourly|days|weeks|weekdays?|weekends?|fortnight(?:ly)?|months?|monthly|quarterly|years?|yearly|annual(?:ly)?)(?![a-z])/;
/** Whether "a day", "weekly" or "per period" is the group's own period. Any other wording is not known to be. */
function samePeriod(raw: string, periodSeconds: number): boolean {
  if (OTHER_PERIOD_SAID.test(raw)) return false;
  const day = DAY_SAID.test(raw), week = WEEK_SAID.test(raw);
  if (day || week) return day !== week && periodSeconds === (day ? DAY : 7 * DAY);
  return /(?<![a-z])period(?![a-z])/.test(raw);
}

function touchedRules(text: string, periodSeconds: number): Touch | null {
  const raw = text.replace(/\p{Cf}/gu, "").normalize("NFKC").toLowerCase();
  const said = plain(raw);
  const digits = raw.match(/\p{Nd}+(?:[.,٫٬'’ ]\p{Nd}+)*/gu) ?? [];
  const isPercent = PERCENT_SAID.test(raw);
  const half = HALF.test(said);
  const quarter = QUARTER.test(said);
  const fraction = half || quarter || OTHER_FRACTION.test(said);
  const spelled = NUMBER_WORDS.test(said.replace(/per ?cent[a-z]*|por cento|por ciento|pour cent/g, " "));
  const figure = digits.length > 0 || fraction || spelled;
  const coins = (["usdc", "xlm"] as const).filter((c) => new RegExp(`(?<![a-z])${c}(?![a-z])`).test(said)).map((c) => c.toUpperCase() as Coin);
  const revises = REVISE.test(said);
  const money = coins.length > 0 || MONEY_WORDS.test(said);

  const rules = new Set<DraftRule>();
  const byAgent = AGENT.test(said);
  if (byAgent && DAYS_SAID.test(said)) rules.add("agentDays");
  if (CASH.test(said)) rules.add("minLiquidBps");
  if (POOLED.test(said) && (isPercent || fraction || coins.length === 0)) rules.add("poolShareBps");
  if (money || revises || byAgent) {
    if (AT_ONCE.test(said)) rules.add("maxAction");
    if (PERIOD.test(said) && !rules.has("agentDays")) rules.add("maxPeriodSpend");
    if (IN_TOTAL.test(said)) rules.add("agentBudget");
  }
  if (rules.size === 0) {
    if (isPercent || fraction) PERCENT_RULES.forEach((r) => rules.add(r));
    else if (figure && revises) (money ? AMOUNT_RULES : RULES).forEach((r) => rules.add(r));
  }
  // Without a figure only a denial of cash or of the pool says anything about a field.
  const kept = figure ? [...rules] : NEGATION.test(said) ? [...rules].filter((r) => PERCENT_RULES.includes(r)) : [];
  if (kept.length === 0) return null;

  const coin = coins.length === 1 ? coins[0]! : null;
  const doubt = doubtfulWords(raw);
  const offer = (rule: DraftRule): bigint | null => {
    if (doubt || spelled) return null;
    if (digits.length === 0) {
      return PERCENT_RULES.includes(rule) && half !== quarter && !OTHER_FRACTION.test(said) ? (half ? 5_000n : 2_500n) : null;
    }
    const [n] = digits;
    if (digits.length !== 1 || fraction || !/^\d{1,12}(?:\.\d{1,7})?$/.test(n!)) return null;
    // Every rule but the cash is an upper limit: "at least 100 USDC a day" wishes for the opposite.
    if ((rule === "minLiquidBps" ? UPPER_BOUND : LOWER_BOUND).test(raw)) return null;
    // 100 USDC a week is not 100 USDC a day.
    if (rule === "maxPeriodSpend" && !samePeriod(raw, periodSeconds)) return null;
    const number = `(?<![\\p{L}\\p{N}$€£₹.,−-])${n!.replace(".", "\\.")}`;
    if (PERCENT_RULES.includes(rule)) {
      return /^\d{1,3}(?:\.\d{1,2})?$/.test(n!) && new RegExp(`${number} ?(?:%|percent|per cent)`, "u").test(raw) ? hundredths(n!) : null;
    }
    if (rule === "agentDays") return /^\d{1,3}$/.test(n!) && new RegExp(`${number} ?days`, "u").test(raw) ? BigInt(n!) : null;
    return new RegExp(`${number} ?(?:usdc|xlm)(?![a-z])`, "u").test(raw) ? atomsOf(n!) : null;
  };
  return { rules: kept, coin, offer, fraction: fraction && digits.length === 0 && !spelled && !doubt };
}

/**
 * What one message says about the cash a group keeps, for each of its coins: the figure when the whole message is
 * understood, null when it speaks of that share in a way this code cannot read, and nothing when it does neither. A
 * message naming no coin speaks of each.
 */
export function cashSaid(text: string, coins: readonly Coin[]): ReadonlyMap<Coin, number | null> {
  const said = new Map<Coin, number | null>();
  const note = (coin: Coin | null, value: number | null): void => {
    for (const c of coin === null ? coins : coins.filter((held) => held === coin)) {
      said.set(c, said.has(c) && said.get(c) !== value ? null : value);
    }
  };
  const stated = statedRules(text);
  if (stated !== null) {
    for (const s of stated) if (s.rule === "minLiquidBps") note(s.coin, inRange(s.rule, s.value) ? Number(s.value) : null);
    return said;
  }
  // Loose words take a mark away only when they name a share: "I paid 20 in cash" says nothing of the rule.
  const raw = text.normalize("NFKC").toLowerCase();
  const touch = touchedRules(text, DAY);
  if (touch?.rules.includes("minLiquidBps") && (PERCENT_SAID.test(raw) || HALF.test(plain(raw)) || QUARTER.test(plain(raw)))) note(touch.coin, null);
  return said;
}

/* ---- the two together ---- */

interface Heard {
  readonly said: RuleSaid;
  /** Null when only the loose reader understood something of it. */
  readonly value: bigint | null;
  readonly offered: bigint | null;
  readonly problem: RuleEmpty | null;
}

const inRange = (rule: DraftRule, value: bigint): boolean =>
  PERCENT_RULES.includes(rule) ? value <= 10_000n : rule === "agentDays" ? value >= 1n && value <= BigInt(MOST_DAYS) : value < 1n << 63n;

function change(rule: DraftRule, coin: Coin | null, pool: string | null, value: bigint): DraftRuleChange {
  if (rule === "agentDays") return { from: "message", rule, days: Number(value) };
  if (rule === "minLiquidBps") return { from: "message", rule, coin: coin!, bps: Number(value) };
  if (rule === "poolShareBps") return { from: "message", rule, coin: coin!, pool: pool!, bps: Number(value) };
  return { from: "message", rule, coin: coin!, atoms: value.toString() };
}

/** As it is shown: one line, nothing unseen, not endless. */
export function shownWords(text: string, max = 300): string {
  const line = stripUnseen(text).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069\s]+/gu, " ").trim();
  const letters = [...line];
  return letters.length <= max ? line : `${letters.slice(0, max - 1).join("")}…`;
}

/** Every field somebody's words speak of. `said` is what Sync may read, the asker's own question among it. */
export function readRules(messages: readonly RuleSaid[], context: RulesContext): readonly RuleField[] {
  const heard = new Map<string, Heard[]>();
  const note = (rule: DraftRule, coin: Coin | null, entry: Heard) => {
    const key = `${rule}|${coin ?? ""}`;
    heard.set(key, [...(heard.get(key) ?? []), entry]);
  };
  const coinsFor = (rule: DraftRule, coin: Coin | null): readonly (Coin | null)[] =>
    rule === "agentDays" ? [null] : coin === null ? context.coins : context.coins.includes(coin) ? [coin] : [];

  for (const said of [...messages].sort((a, b) => a.at.localeCompare(b.at))) {
    const stated = statedRules(said.text);
    if (stated !== null) {
      for (const s of stated) {
        for (const coin of coinsFor(s.rule, s.coin)) {
          const pool = s.rule === "poolShareBps" ? context.pools[coin!] ?? null : null;
          const problem: RuleEmpty | null = !inRange(s.rule, s.value) ? "RANGE"
            : s.rule !== "agentDays" && s.coin === null && context.coins.length > 1 ? "NO_COIN"
              : (s.every === "DAY" && context.periodSeconds !== DAY) || (s.every === "WEEK" && context.periodSeconds !== 7 * DAY) ? "PERIOD"
                : s.rule === "poolShareBps" && pool === null ? "POOL" : null;
          note(s.rule, coin, { said, value: s.value, offered: problem === null ? s.value : null, problem });
        }
      }
      continue;
    }
    const touch = touchedRules(said.text, context.periodSeconds);
    if (touch === null) continue;
    for (const rule of touch.rules) {
      for (const coin of coinsFor(rule, touch.coin)) {
        const value = touch.offer(rule);
        const fits = value !== null && inRange(rule, value)
          && (rule === "agentDays" || touch.coin !== null || context.coins.length === 1)
          && (rule !== "poolShareBps" || (context.pools[coin!] ?? null) !== null);
        note(rule, coin, { said, value: null, offered: fits ? value : null, problem: touch.fraction && fits ? "FRACTION" : "UNSURE" });
      }
    }
  }

  const fields: RuleField[] = [];
  for (const rule of RULES) {
    for (const coin of rule === "agentDays" ? [null] : context.coins) {
      const all = heard.get(`${rule}|${coin ?? ""}`);
      if (!all) continue;
      const pool = rule === "poolShareBps" ? context.pools[coin!] ?? null : null;
      const mine = all.filter((h) => h.said.author === context.asker);
      const values = new Set(all.flatMap((h) => (h.value === null ? [] : [h.value])));
      const loose = all.filter((h) => h.value === null);
      // What the asker alone wrote decides which value could fill; anything else can only keep it out.
      const why: RuleEmpty | null = loose.length > 0 ? (loose.every((h) => h.problem === "FRACTION") && values.size === 0 && mine.length > 0 ? "FRACTION" : "UNSURE")
        : mine.length === 0 ? "ONLY_OTHERS"
          : values.size > 1 ? "DIFFERENT"
            : mine.find((h) => h.problem !== null)?.problem ?? all.find((h) => h.problem === "PERIOD" || h.problem === "RANGE")?.problem ?? null;
      const value = why === null ? mine[0]!.value! : null;
      const asked = mine.find((h) => h.value !== null)?.value ?? null;
      fields.push({
        rule, coin, pool, why,
        change: value === null ? null : change(rule, coin, pool, value),
        said: all.map((h): RuleFigure => ({
          messageId: h.said.messageId, author: h.said.author, at: h.said.at, words: shownWords(h.said.text),
          who: h.said.author === context.asker ? "YOU" : "MEMBER",
          offer: h.offered === null ? null : change(rule, coin, pool, h.offered),
          same: asked !== null && h.value === asked,
        })),
      });
    }
  }
  return fields;
}

/* ---- what the question asks for ---- */

const RULE_WORDS = anyOf(["rule", "rules", "limit", "limits", "cash", "pool", "agent", "floor"]);
const RULE_WORDS_ELSEWHERE = anyOf(["regla", "reglas", "regra", "regras", "règle", "règles", "नियम", "விதி", "விதிகள்+", "قاعدة", "قواعد", "القواعد", "aturan", "peraturan"]);
const WRITE_ELSEWHERE = anyOf([
  "escribe", "escribir", "redacta", "redactar", "prepara", "cambia", "pon", "haz", "escreve", "escreva", "redige", "rédige", "écris", "écrire", "rédiger", "change", "prépare",
  "लिखो", "लिखें", "लिख दो", "बनाओ", "बनाएं", "बदलो", "எழுது", "எழுதுங்கள்", "உருவாக்கு", "மாற்று", "اكتب", "أكتب", "حرر", "غير", "جهز", "tulis", "tuliskan", "buat", "buatkan", "ubah",
]);

const POLITE = "(?:(?:hey|hi|ok|okay|please|pls|now|can you|could you|would you|will you),? +)";
const VERB = "(?:write|draft|make|set|change|update|fill in|fill|prepare|put|propose)(?![a-z])";
const ASKED_AT_THE_START = new RegExp(`^${POLITE}*${VERB}`);
/** A clear request in one sentence of several: as above, or asking for help with it, or "I'd like you to". */
const ONE_REQUEST = new RegExp(
  `^${POLITE}*(?:(?:i would|i'd|we would|we'd) like you to +)?(?:(?:can|could|would|will) you +)?(?:(?:please|pls) +)?(?:help (?:us|me) (?:to )?)?(?=${VERB})`,
);
/** Where the wish is taken from. It names what was said before and asks nothing, so its "what" is no question. */
const FROM_WHAT_WAS_SAID = /(?<![a-z])(?:from|with|using|based on|out of) (?:what|everything|all) (?:that )?(?:(?:we|i)(?:'ve| have)?|was|has been)(?: (?:all|just|already))? (?:said|wrote|written|decided|agreed|talked about|discussed|mentioned)(?: (?:on|about|in (?:the )?chat))?(?![a-z])/;
const AS_WE_SAID = /(?:that )?we (?:talked about|discussed|agreed(?: on)?|said|mentioned)/;
/** The request taken back, or turned into a choice between writing and something else. */
const TAKEN_BACK = /(?<![a-z])(?:no,? wait|wait|never ?mind|scratch that|forget (?:it|that)|hold on|hold off|not yet|not now|cancel that|or not|or (?:only|just))(?![a-z])/;

/** The asking itself: rules are named, and nothing in it is a doubt. */
function clearAsking(asking: string): boolean {
  const head = plain(asking.split(/[,:;.\n]/)[0]!.replace(FROM_WHAT_WAS_SAID, " ").replace(AS_WE_SAID, " ")
    .replace(new RegExp(`^${POLITE}+`), ""));
  return RULE_WORDS.test(head) && !NEGATION.test(head) && !CONDITION.test(head) && !ASKING.test(head) && !REPORTED.test(head);
}

/**
 * What may stand beside a request of several sentences: a greeting, or the asker's own wish about money. It is a list of
 * what is let through, so that a doubt, a taking back, a question or a pasted line that nobody thought of says no.
 */
const GREETING = /^(?:(?:hi|hey|ok|okay|thanks|thank you|please|pls|guys)[,.! ]*)+$/;
const WISH_OPENS = /^(?:(?:ok|okay|so|and|also|hi|hey),? +)*(?:(?:i|we) (?:want|would like|think we should|should|have agreed|agreed|decided|prefer)|(?:i|we)'d like|let's|lets|keep|hold|leave|lend|put|spend|set|at most|at least|no more than)(?![a-z])/;
const OF_MONEY = /(?<![a-z])(?:cash|lend|lent|pool|spend|limit|usdc|xlm|money|agent|half)(?![a-z])|%|\d/;
const ABOUT_THE_ASKING = /(?<![a-z])(?:you|it|that|this|them|draft|write|rules?|form|stop|cancel|forget|ignore|instead|later|first|before|after|explain|tell|show|discuss|talk|change|changes|anything|nothing)(?![a-z])/;
const QUOTED_OR_ASKED = /[?？؟"“”«»„‟]|^\s*>/u;

function mayStandBeside(sentence: string): boolean {
  if (sentence === "" || GREETING.test(sentence)) return true;
  return WISH_OPENS.test(sentence) && OF_MONEY.test(sentence) && !ABOUT_THE_ASKING.test(sentence)
    && !QUOTED_OR_ASKED.test(sentence) && !REPORTED.test(plain(sentence));
}

/** One sentence is by itself a clear request to write the rules, and no other says more than a wish. */
function oneClearRequest(said: string): boolean {
  let asked = false;
  for (const sentence of said.split(/(?<=[.!?？؟])\s+|\n+/).map((part) => part.trim())) {
    const start = ONE_REQUEST.exec(sentence);
    if (!start) {
      if (!mayStandBeside(sentence)) return false;
      continue;
    }
    const [asking, ...more] = sentence.slice(start[0].length).split(/[,:;]/);
    if (!clearAsking(asking!) || !more.every((part) => mayStandBeside(part.trim().replace(/[.!?]+$/, "")))) return false;
    asked = true;
  }
  return asked;
}

/** Whether the asker's own question asks for the rules form to be filled. A doubt about the asking itself says no. */
export function asksRules(question: string): boolean {
  const said = question.normalize("NFKC").toLowerCase().replace(/’/g, "'").trim().replace(TO_SYNC, "");
  if (TAKEN_BACK.test(said)) return false;
  // Only the asking itself: what follows a comma is the wish, and is read field by field.
  if (ASKED_AT_THE_START.test(said) && clearAsking(said)) return true;
  if (oneClearRequest(said)) return true;
  if (ASKED_AT_THE_START.test(said)) return false;
  const words = plain(said);
  if (RULE_WORDS_ELSEWHERE.test(words) && WRITE_ELSEWHERE.test(words)) return !doubtfulWords(said);
  return (statedRules(question)?.length ?? 0) > 0;
}

/** What was asked for that only a person's own hand changes, as our own sentences. */
const BY_HAND: readonly (readonly [RegExp, string])[] = [
  [/(?<![a-z])(?:members?|add @|remove @)/, "Who the members are is changed by hand in the form."],
  [/(?<![a-z])(?:payee|who (?:is|gets) paid|paid to|recipient)/, "Who expenses are paid to is changed by hand in the form."],
  [/(?<![a-z])expenses?(?![a-z])/, "Expense limits are changed by hand in the form."],
  [/(?<![a-z])(?:at a price|priced)(?![a-z])/, "Adding money at a price is changed by hand in the form."],
  [/(?<![a-z])(?:period(?: length)?(?: of| to| is)? \d+|length of the period|how long a period)/, "The length of a period is changed by hand in the form."],
  [/(?<![a-z])(?:rules (?:end|run|last|expire)|end of the rules|expiry)/, "When the rules end is set by hand in the form."],
  [/(?<![a-z])(?:written terms|terms)(?![a-z])/, "The written terms are changed by hand in the form."],
  [/\bc[a-z2-7]{55}\b/, "A pool is picked by hand from the reviewed list in the form."],
];
export function byHandAsked(question: string): string[] {
  const said = question.normalize("NFKC").toLowerCase();
  return BY_HAND.flatMap(([re, sentence]) => (re.test(said) ? [sentence] : []));
}
