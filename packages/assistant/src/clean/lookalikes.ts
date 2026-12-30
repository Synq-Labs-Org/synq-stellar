/**
 * Typed text that looks like one of our names or slots is made harmless. It is compared in a plain form (other
 * alphabets' twins of Latin letters, wide and small forms, accents), and the matching place of the text is replaced.
 */
import { NAME_LIKE_PATTERN } from "../shapes/index.ts";

const TWINS: Readonly<Record<string, string>> = {
  "а": "a", "в": "b", "с": "c", "ԁ": "d", "е": "e", "һ": "h", "н": "h", "і": "i", "ј": "j", "к": "k", "м": "m", "о": "o",
  "р": "p", "ѕ": "s", "т": "t", "у": "y", "х": "x", "ԝ": "w", "ԛ": "q", "п": "n", "г": "r",
  "α": "a", "β": "b", "ϲ": "c", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "χ": "x", "ω": "w", "η": "n",
  "ƒ": "f", "ɡ": "g", "ɢ": "g", "ʜ": "h", "ᴍ": "m", "ᴡ": "w", "ᴄ": "c", "ᴅ": "d",
  "⦃": "{{", "⦄": "}}", "❴": "{", "❵": "}", "ˍ": "_", "‗": "_", "⎽": "_",
};

interface Plain { readonly text: string; readonly from: number[]; readonly to: number[] }
function plainForm(text: string): Plain {
  const from: number[] = [];
  const to: number[] = [];
  let out = "";
  let at = 0;
  for (const c of text) {
    const folded = c.normalize("NFKD").replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, "").toLowerCase();
    let plain = "";
    for (const x of folded) plain += TWINS[x] ?? x;
    for (let i = 0; i < plain.length; i++) { from.push(at); to.push(at + c.length); }
    out += plain;
    at += c.length;
  }
  return { text: out, from, to };
}

/**
 * A coin's code written with letters that only look like it is another coin's name, or a trick. The model reads both as
 * the same, so it is told that they are not.
 */
const COIN_CODE = /(?<![\p{L}\p{N}])(?:usdc|xlm)(?![\p{L}\p{N}])/gu;
export function falseCoins(text: string): { readonly start: number; readonly end: number; readonly like: string }[] {
  const plain = plainForm(text);
  return [...plain.text.matchAll(COIN_CODE)]
    .map((m) => ({ start: plain.from[m.index]!, end: plain.to[m.index + m[0].length - 1]!, like: m[0] }))
    .filter((found) => text.slice(found.start, found.end).toLowerCase() !== found.like);
}
export function markFalseCoins(text: string): string {
  let out = "";
  let done = 0;
  for (const { start, end, like } of falseCoins(text)) {
    out += `${text.slice(done, start)}[not ${like.toUpperCase()}: look-alike letters]`;
    done = end;
  }
  return out + text.slice(done);
}

export function defuseNames(text: string): string {
  const plain = plainForm(text);
  let out = "";
  let done = 0;
  for (const m of plain.text.matchAll(NAME_LIKE_PATTERN)) {
    const start = Math.max(done, plain.from[m.index]!);
    const end = plain.to[m.index + m[0].length - 1]!;
    const instead = m[0] === "{{" ? "(" : m[0] === "}}" ? ")" : "[removed]";
    out += text.slice(done, start) + instead;
    done = Math.max(end, done);
  }
  return out + text.slice(done);
}
