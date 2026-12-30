/**
 * A short message is always quoted whole: "Shall we lend the deposit? No." says the opposite without its last word.
 * From a longer one quotes show whole sentences, using the same `sentences()` boundary rule as wishes so no half-sentence can be
 * cut out in any language. If the expanded sentence(s) exceed `QUOTE_MAX_LETTERS`, the stretch is refused instead of
 * being cut in the middle.
 */
import { stripUnseen } from "../clean/index.ts";
import { sentences } from "../shapes/index.ts";

export const QUOTE_MAX_LETTERS = 4_000;
/** Up to this many letters a message is quoted whole, whatever stretch was asked for. */
export const QUOTE_WHOLE_LETTERS = 400;

export type QuoteCut =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "INVALID" | "TOO_LONG" };

export function cutQuote(rawText: string, start?: number, end?: number, wholeUpTo = QUOTE_WHOLE_LETTERS): QuoteCut {
  const text = stripUnseen(rawText);
  if (start === undefined && end === undefined) {
    return text.length > QUOTE_MAX_LETTERS ? { ok: false, reason: "TOO_LONG" } : { ok: true, text };
  }
  if (start === undefined || end === undefined || !Number.isInteger(start) || !Number.isInteger(end)) {
    return { ok: false, reason: "INVALID" };
  }
  if (start < 0 || end <= start || end > text.length || text.slice(start, end).trim() === "") {
    return { ok: false, reason: "INVALID" };
  }

  if (text.length <= wholeUpTo) return { ok: true, text };

  let s = start;
  let e = end;
  while (s < e && /\s/.test(text[s]!)) s++;
  while (e > s && /\s/.test(text[e - 1]!)) e--;

  const spans = sentences(text);
  const overlapping = spans.filter((span) => span.end > s && span.start < e);
  if (overlapping.length === 0) return { ok: false, reason: "INVALID" };

  const first = overlapping[0]!;
  const last = overlapping.at(-1)!;
  const prefix = first !== spans[0] ? "…" : "";
  const suffix = last !== spans.at(-1) ? "…" : "";
  const quoted = `${prefix}${text.slice(first.start, last.end)}${suffix}`;
  return quoted.length > QUOTE_MAX_LETTERS ? { ok: false, reason: "TOO_LONG" } : { ok: true, text: quoted };
}
