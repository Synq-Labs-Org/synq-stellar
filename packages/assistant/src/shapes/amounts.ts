/**
 * Whether a question names one plain amount. Words before and after a number change what it means ("half of 60",
 * "60 less 5", "2 tickets"), and no list of such words is ever complete. So this is a list of what MAY stand in the
 * question; anything else leaves the amount empty, and the person types it.
 */
import { normalizeUsername, USERNAME_PATTERN } from "@sync-stellar/schemas";
import type { Coin } from "./facts.ts";
import type { Span } from "./words.ts";

type Kind = "number" | "name" | "word" | "mark";
interface Token { readonly kind: Kind; readonly text: string; readonly span: Span }

const VERBS = ["pay", "send", "ask", "request", "add", "deposit", "swap", "sell", "put", "transfer"];
const LINKS = ["for", "to", "from", "in", "into"];
const COINS_SAID = ["usdc", "xlm"];
/** What a payment may be for. None of them may follow a number: "2 tickets" counts tickets. */
const NOUNS = ["dinner", "lunch", "breakfast", "drinks", "coffee", "rent", "groceries", "tickets", "taxi", "hotel", "food", "gift", "trip", "flights"];
/** How a person asks. None of them may stand directly beside the number. */
const ASKING = ["please", "can", "could", "would", "will", "you", "i", "want", "need", "hi", "hey", "ok"];
const WORDS = new Set([...VERBS, ...LINKS, ...COINS_SAID, ...NOUNS, ...ASKING, "the", "a", "an", "our", "my", "group", "pot", "money"]);

/** The question in pieces, or null when something in it is not on the lists. */
function tokens(question: string): Token[] | null {
  const out: Token[] = [];
  for (const m of question.matchAll(/(@[\p{L}\p{N}\p{M}\p{Cf}_]+)|([0-9]+(?:\.[0-9]+)?)|([A-Za-z]+)|([.,!?:])|([ \t\r\n\u00a0]+)|([^])/gu)) {
    const [raw, name, number, word, mark, space, other] = m;
    if (space !== undefined) continue;
    if (other !== undefined) return null;
    const span = { start: m.index, end: m.index + raw.length };
    if (name !== undefined) {
      if (!USERNAME_PATTERN.test(normalizeUsername(name))) return null;
      out.push({ kind: "name", text: name, span });
    } else if (number !== undefined) out.push({ kind: "number", text: number, span });
    else if (word !== undefined) {
      const lower = word.toLowerCase();
      if (!WORDS.has(lower)) return null;
      out.push({ kind: "word", text: lower, span });
    } else out.push({ kind: "mark", text: mark!, span });
  }
  return out;
}

const is = (t: Token | undefined, list: readonly string[]): boolean => t?.kind === "word" && list.includes(t.text);

/** What may stand directly before the number. "for" only after a name or a coin: "dinner for 4" counts people. */
function mayStandBefore(t: readonly Token[], at: number): boolean {
  const one = t[at - 1];
  if (one === undefined || one.kind === "name" || one.text === "," || one.text === ":") return true;
  if (is(one, [...VERBS, "please"])) return true;
  return is(one, ["for"]) && (t[at - 2]?.kind === "name" || is(t[at - 2], COINS_SAID));
}
/** What may stand directly after the number, or after the coin behind it. */
const mayStandAfter = (t: Token | undefined): boolean =>
  t === undefined || t.kind === "name" || (t.kind === "mark" && t.text !== ":") || is(t, [...LINKS, "please"]);

interface Read { readonly words: string; readonly span: Span; readonly coin: Coin | null }

/**
 * The one number of the question and the coin that goes with it, or null. Null when there are two numbers, two coins
 * outside "20 XLM for USDC", or anything that is not on the lists, such as "half", "about", "-", "/" or "each".
 */
export function plainAmount(question: string): Read | null {
  const t = tokens(question);
  if (t === null) return null;
  const numbers = t.flatMap((token, i) => (token.kind === "number" ? [i] : []));
  const [at, second] = numbers;
  if (at === undefined || second !== undefined || !mayStandBefore(t, at)) return null;
  const behind = is(t[at + 1], COINS_SAID) ? t[at + 1]! : null;
  if (!mayStandAfter(t[at + (behind === null ? 1 : 2)])) return null;
  const coins = t.filter((token) => is(token, COINS_SAID));
  const swapped = coins.length === 2 && behind !== null && coins[0] === behind && is(t[at + 2], ["for", "to"]) && coins[1] === t[at + 3];
  if (coins.length > 1 && !swapped) return null;
  const coin = behind ?? coins[0];
  return { words: t[at]!.text, span: t[at]!.span, coin: coin === undefined ? null : (coin.text.toUpperCase() as Coin) };
}

/** Whether every word of the question is on the list, the phrase for "all of my balance" aside. */
export function onlyListedWords(question: string): boolean {
  const spaced = ` ${question.replace(/[.,!?:]/g, " $& ")} `;
  return tokens(spaced.replace(new RegExp(WHOLE.YOUR_BALANCE.source, "i"), " ")) !== null;
}

/** The phrases that mean the whole of one of the asker's own figures. */
const WHOLE = {
  YOUR_BALANCE: /(?<= )(everything|(all (of )?)?my (whole )?balance|all (of )?my (usdc|xlm)( balance)?)(?= )/,
  YOUR_SHARE_VALUE: /(?<= )(all (of )?my (whole )?share|my whole share)(?= )/,
};

/**
 * Whether the question asks for the whole of the asker's balance or share, so a ledger figure may fill an amount.
 * "half my balance", "my share of dinner" or any number say no.
 */
export function wholeFigureAsked(question: string, label: keyof typeof WHOLE): boolean {
  const spaced = ` ${question.replace(/[.,!?:]/g, " ").replace(/[A-Z]/g, (c) => c.toLowerCase()).split(/[ \t\r\n\u00a0]+/).filter(Boolean).join(" ")} `;
  if (!WHOLE[label].test(spaced)) return false;
  const rest = tokens(spaced.replace(WHOLE[label], ""));
  return rest !== null && rest.every((t) => t.kind !== "number" && !is(t, ["a", "an", "my"]));
}
