/**
 * Pointing at the asker's own words. The model never types a figure, a name or a sentence into a form or into
 * memory: it copies words that already stand in the question, and code finds them there.
 */
import { normalizeUsername, USERNAME_PATTERN } from "@sync-stellar/schemas";

/** Where something stands in a text, counted in UTF-16 units, end not included. */
export interface Span { readonly start: number; readonly end: number }

const WORD = /[\p{L}\p{N}_@]/u;
const DIGIT = /\p{N}/u;
/** True when the character at `i` continues the word or number that ends (step -1) or starts (step 1) beside it. */
function joins(text: string, i: number, step: 1 | -1): boolean {
  const c = text[i];
  if (c === undefined) return false;
  if (WORD.test(c)) return true;
  // "1.5", "1,000", "1 000" and "1'000" are one number; so is what follows a sign.
  if (/[.,'’\s]/.test(c) && DIGIT.test(text[i + step] ?? "")) return DIGIT.test(text[i - step] ?? "");
  return step === -1 && (c === "-" || c === "−");
}

/** The one place where `words` stand as whole words. Absent, or there twice: null. */
export function locate(text: string, words: string): Span | null {
  if (words === "" || words.trim() !== words) return null;
  const found: Span[] = [];
  for (let at = text.indexOf(words); at !== -1 && found.length < 2; at = text.indexOf(words, at + 1)) {
    const end = at + words.length;
    if (!joins(text, at - 1, -1) && !joins(text, end, 1)) found.push({ start: at, end });
  }
  return found.length === 1 ? found[0]! : null;
}

/**
 * The exact @usernames in a question, each once, as the app writes them (`@Ravi` is `ravi`). The whole run of
 * letters, marks and unseen characters after "@" must be a username, so a look-alike letter from another script
 * refuses it instead of cutting it short. "@ann-b" is not "@ann".
 */
export function mentions(text: string): readonly { readonly username: string; readonly span: Span }[] {
  const found = new Map<string, Span>();
  for (const m of text.matchAll(/(?<![\p{L}\p{N}\p{M}\p{Cf}_@.])@([\p{L}\p{N}\p{M}\p{Cf}_]+)(?![\p{L}\p{N}\p{M}\p{Cf}_@-]|\.[\p{L}\p{N}])/gu)) {
    const username = normalizeUsername(m[1]!);
    if (USERNAME_PATTERN.test(username) && !found.has(username)) found.set(username, { start: m.index, end: m.index + m[0].length });
  }
  return [...found].map(([username, span]) => ({ username, span }));
}

const END_MARK = /[.!?‼⁇⁈⁉।॥。｡？！؟۔։።။]/u;
/** In en, de, es, fr, hi and ta. A word too many only makes a piece longer, so doubtful ones are in. */
const ABBREVIATIONS = new Set(
  ("e.g i.e etc vs viz cf al mr mrs ms mx dr prof sr jr st mt rev hon gen col capt lt sgt no nr fig vol pp ch sec ref " +
    "approx appx incl excl esp resp est dept govt co ltd inc corp max min avg misc acct amt bal qty rs inr " +
    "jan feb mar apr jun jul aug sep sept oct nov dec smt shri kum bzw ggf inkl exkl usw evtl ca bspw sog vgl zzgl abzgl " +
    "sra srta dra ud uds ej aprox núm pág avda mme mlle env डॉ श्री श्रीमती प्रो रु पं कु திரு டாக் ரூ").split(" "),
);

/** True when this mark may stand inside a sentence, whatever follows it. */
function doubtful(text: string, at: number, mark: string): boolean {
  if (mark.includes("..")) return true;
  if (mark !== ".") return false;
  const before = text.slice(Math.max(0, at - 40), at);
  // A spaced or half typed ellipsis: ". . .", "…."
  if (before === "" || /[\s…]$/u.test(before) || /^\s*[.…]/u.test(text.slice(at + 1, at + 40))) return true;
  // "3. Mai", "1. Sell": an ordinal or the number of a list.
  if (/(?<![\p{N}.,])\p{N}{1,2}$/u.test(before)) return true;
  const token = (/[\p{L}\p{M}.]*$/u.exec(before)![0]).toLowerCase();
  // One letter ("J.", "z."), dotted letters ("p.ej."), or a known short form.
  return ABBREVIATIONS.has(token) || token.replace(/\p{M}/gu, "").length === 1 || /^(?:\p{L}\p{M}*\.)+\p{L}\p{M}*$/u.test(token);
}

/**
 * The sentences of a message, shared by wishes and quotes. An end is a mark followed by space and then by something
 * that does not go on: a letter that is not lower case. A line break, an ellipsis or an abbreviation is no end by
 * itself, and in doubt the piece grows, so that no half of what somebody said is shown as the whole.
 */
export function sentences(text: string): readonly Span[] {
  const out: Span[] = [];
  let start = 0;
  const push = (to: number) => {
    const raw = text.slice(start, to);
    const from = start + raw.length - raw.trimStart().length;
    const end = start + raw.trimEnd().length;
    if (end > from) out.push({ start: from, end });
  };
  const word = /[\p{L}\p{N}]/gu;
  for (const m of text.matchAll(new RegExp(`${END_MARK.source}+`, "gu"))) {
    const after = m.index + m[0].length;
    if (!/\s/u.test(text[after] ?? "") || doubtful(text, m.index, m[0])) continue;
    word.lastIndex = after;
    const next = word.exec(text)?.[0];
    if (next === undefined || /[\p{Ll}\p{N}]/u.test(next)) continue;
    push(after);
    start = after;
  }
  push(text.length);
  return out;
}
