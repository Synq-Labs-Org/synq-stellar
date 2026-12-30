/** Usernames as typed, and why one is not allowed. The server normalises and decides; this only says so sooner. */
import { normalizeUsername, USERNAME_PATTERN } from "@sync-stellar/schemas";
import { shortAddress } from "./payments.ts";

export { normalizeUsername };

/** Null when the name has the right shape. */
export function usernameProblem(name: string): string | null {
  if (USERNAME_PATTERN.test(name)) return null;
  if (/[^a-z0-9_]/.test(name)) return "Only the letters a to z, the digits 0 to 9 and underscore are allowed.";
  if (!/^[a-z]/.test(name)) return "It has to start with a letter.";
  if (name.length < 3) return "It needs at least 3 characters.";
  return "It can have at most 20 characters.";
}

/** A suffix that tells which member a name belongs to. */
const tag = (username: string | null | undefined, smartAccount?: string | null | undefined): string =>
  (username ? `@${username}` : smartAccount ? shortAddress(smartAccount) : "another member");

const INVISIBLE_OR_BIDI = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** Ordinary Latin alphabets with their accents: Basic Latin, Latin-1, Latin Extended-A, and Latin Extended Additional. */
const ORDINARY_LATIN = /^[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF\u0100-\u017E\u1E00-\u1EFF]$/;
const SCRIPTS: readonly [string, RegExp][] = [
  ["Latin", /\p{Script=Latin}/u], ["Greek", /\p{Script=Greek}/u], ["Cyrillic", /\p{Script=Cyrillic}/u],
  ["Arabic", /\p{Script=Arabic}/u], ["Hebrew", /\p{Script=Hebrew}/u], ["Devanagari", /\p{Script=Devanagari}/u],
  ["Bengali", /\p{Script=Bengali}/u], ["Gurmukhi", /\p{Script=Gurmukhi}/u], ["Gujarati", /\p{Script=Gujarati}/u],
  ["Oriya", /\p{Script=Oriya}/u], ["Tamil", /\p{Script=Tamil}/u], ["Telugu", /\p{Script=Telugu}/u],
  ["Kannada", /\p{Script=Kannada}/u], ["Malayalam", /\p{Script=Malayalam}/u], ["Sinhala", /\p{Script=Sinhala}/u],
  ["Thai", /\p{Script=Thai}/u], ["Lao", /\p{Script=Lao}/u], ["Tibetan", /\p{Script=Tibetan}/u],
  ["Myanmar", /\p{Script=Myanmar}/u], ["Georgian", /\p{Script=Georgian}/u], ["Armenian", /\p{Script=Armenian}/u],
  ["Hangul", /\p{Script=Hangul}/u], ["Han", /\p{Script=Han}/u], ["Hiragana", /\p{Script=Hiragana}/u],
  ["Katakana", /\p{Script=Katakana}/u], ["Ethiopic", /\p{Script=Ethiopic}/u], ["Cherokee", /\p{Script=Cherokee}/u],
  ["Khmer", /\p{Script=Khmer}/u], ["Mongolian", /\p{Script=Mongolian}/u],
];

/**
 * True when a name holds a direction control, an invisible character, letters of more than one script,
 * or Latin letters outside the ordinary alphabets with their accents. Such a name always carries its tag.
 */
export function needsDisambiguating(name: string): boolean {
  if (INVISIBLE_OR_BIDI.test(name)) return true;
  const found = new Set<string>();
  for (const ch of name) {
    if (!/\p{L}/u.test(ch)) continue;
    if (/\p{Script=Common}|\p{Script=Inherited}/u.test(ch)) continue;
    const match = SCRIPTS.find(([, re]) => re.test(ch));
    if (!match) return true;
    const [script] = match;
    if (script === "Latin" && !ORDINARY_LATIN.test(ch)) return true;
    found.add(script);
    if (found.size > 1) return true;
  }
  return false;
}

/** Somebody else who calls themself "You" (or has an unusual/mixed name) is shown with their username. */
export const apartFromReader = (displayName: string, username: string | null | undefined, smartAccount?: string | null | undefined): string =>
  (readsAs(displayName) === "you" || needsDisambiguating(displayName) ? `${displayName.trim()} (${tag(username, smartAccount)})` : displayName);

/** Letters of other alphabets and small capitals that are drawn like Latin ones. Not every such letter there is: the ones met in names. */
const ALIKE: Readonly<Record<string, string>> = {
  а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", ү: "y", х: "x", і: "i", ј: "j", ѕ: "s", ԛ: "q", ԝ: "w", һ: "h", ӏ: "l", ԁ: "d",
  α: "a", β: "b", ε: "e", ζ: "z", η: "h", ι: "i", κ: "k", μ: "m", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x",
  ɑ: "a", ɡ: "g", ı: "i", ȷ: "j", ⅼ: "l", "∣": "l", "│": "l", ǀ: "l",
  ᴀ: "a", ʙ: "b", ᴄ: "c", ᴅ: "d", ᴇ: "e", ꜰ: "f", ɢ: "g", ʜ: "h", ɪ: "i", ᴊ: "j", ᴋ: "k", ʟ: "l", ᴍ: "m", ɴ: "n", ᴏ: "o", ᴘ: "p", ꞯ: "q", ʀ: "r", ꜱ: "s", ᴛ: "t", ᴜ: "u", ᴠ: "v", ᴡ: "w", ʏ: "y", ᴢ: "z",
};
/** Capitals that look like another letter than their small form does. */
const ALIKE_CAPITALS: Readonly<Record<string, string>> = { Β: "B", Η: "H", Ι: "I", Μ: "M", Ν: "N", Ρ: "P", Υ: "Y", Χ: "X", Ζ: "Z", Ӏ: "L", І: "I", Ү: "Y" };

/**
 * What a name reads as: full width and other forms folded, characters that draw nothing, spaces and punctuation left
 * out, look-alike letters made one, and no case.
 */
export const readsAs = (name: string): string => Array.from(
  name.normalize("NFKC").replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{P}\p{Z}\s]/gu, ""),
  (c) => ALIKE[(ALIKE_CAPITALS[c] ?? c).toLowerCase()] ?? (ALIKE_CAPITALS[c] ?? c).toLowerCase(),
).join("");
/** Also with an i, a one and an upright bar taken for an l, folded after NFKC and lookalike mapping. */
const readings = (name: string): string[] => {
  const folded = readsAs(name);
  return [...new Set([folded, folded.replace(/[i1|]/g, "l")])];
};

/**
 * The people of one group as they are named on its pages: where two names read the same, or a name holds a direction
 * control, an invisible character, mixed scripts or unusual Latin letters, each also carries its username, or its
 * short address. Somebody else who calls themself "You" is told apart from the reader.
 */
export function tellApart<T extends { userId: string; displayName: string; username?: string | null | undefined; smartAccount?: string | null | undefined }>(people: readonly T[], me: string): T[] {
  const count = new Map<string, number>();
  for (const p of people) for (const r of readings(p.displayName)) count.set(r, (count.get(r) ?? 0) + 1);
  return people.map((p) => {
    if (readings(p.displayName).some((r) => count.get(r)! > 1) || needsDisambiguating(p.displayName)) {
      return { ...p, displayName: `${p.displayName.trim()} (${tag(p.username, p.smartAccount)})` };
    }
    return p.userId === me ? p : { ...p, displayName: apartFromReader(p.displayName, p.username, p.smartAccount) };
  });
}
