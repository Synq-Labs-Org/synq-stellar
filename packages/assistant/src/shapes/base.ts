/** Primitives every shape is built from. Pure: no node, no network, no database. */
import { z } from "zod";

/** Deeper than any shape here needs; refused before a schema looks at the value. */
export const MAX_DEPTH = 16;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

/**
 * True when a value is plain JSON data: finite numbers, plain objects and arrays, no prototype key, not too deep.
 * A schema alone is not enough, because a validation library may skip a `__proto__` key without saying so.
 */
export function isPlainData(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || depth >= MAX_DEPTH) return false;
  if (Array.isArray(value)) return value.every((item) => isPlainData(item, depth + 1));
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.getOwnPropertyNames(value).every((key) => !FORBIDDEN_KEYS.has(key) && isPlainData((value as Record<string, unknown>)[key], depth + 1));
}

/** Counts nesting without parsing, so that a deeply nested line never reaches the parser. */
export function tooDeep(json: string): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") { if (++depth > MAX_DEPTH) return true; }
    else if (c === "}" || c === "]") depth--;
  }
  return false;
}

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

/** The only way to read an untrusted value into a shape. The reason for a refusal is deliberately not returned. */
export function parseShape<S extends z.ZodType>(schema: S, value: unknown): Parsed<z.output<S>> {
  if (!isPlainData(value)) return { ok: false };
  const result = schema.safeParse(value);
  return result.success ? { ok: true, value: result.data } : { ok: false };
}

/**
 * Control characters, lone surrogates, marks that turn text around and characters nobody can see. Joiners
 * (U+200C, U+200D), direction marks and the emoji variation selector stay: emoji and several scripts need them.
 */
const HIDDEN = /[\p{Cc}\p{Cs}\u200b\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/u;
export const hasHidden = (text: string): boolean => HIDDEN.test(text);
/** Line breaks and tabs are part of a message. */
export const hasHiddenInText = (text: string): boolean => HIDDEN.test(text.replace(/[\n\r\t]/g, ""));

/** One visible line written by our code or by the model. */
export const line = (max: number) => z.string().min(1).max(max).refine((s) => !hasHidden(s), "hidden or control character");
/** Text a person wrote. It may hold line breaks. */
export const personText = (max: number) => z.string().max(max).refine((s) => !hasHiddenInText(s), "hidden or control character");

export const timeSchema = z.iso.datetime();
export const ledgerSchema = z.int().positive().max(0xffff_ffff);
export const countSchema = z.int().min(0).max(1_000_000_000);
