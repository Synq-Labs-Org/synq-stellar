/**
 * Read from a message before any model is asked, by plain word lists. It decides only what is shown, never an action,
 * and nothing about the reading is stored, counted or logged.
 */
import { sentences } from "../shapes/words.ts";
import { stripUnseen } from "../clean/index.ts";
import { DISTRESS, LEAVE, SEND_AGAIN } from "./lists.ts";

export { LANGUAGES, type Language } from "./lists.ts";
export { DISTRESS_ANSWER, HELP_LINES, type HelpLine } from "./distress.ts";

export interface Heard {
  /** Stops everything else: no talk of money, and nobody but the asker is told. */
  readonly distress: boolean;
  readonly leave: boolean;
  readonly sendAgain: boolean;
}

/** Lower case, accents off Latin and Arabic letters, apostrophes out, everything that is no letter or digit one space. */
export function plain(text: string): string {
  return stripUnseen(text).normalize("NFKC").toLowerCase().normalize("NFD")
    .replace(/(?<=[\p{Script=Latin}\p{Script=Arabic}]\p{M}*)\p{M}+/gu, "").normalize("NFC")
    .replace(/['’‘ʼ`´]/g, "").replace(/ـ/g, "").replace(/ى/g, "ي").replace(/ة/g, "ه")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

const matcher = (lists: Readonly<Record<string, readonly string[]>>): ((said: string) => boolean) => {
  // The lists are written in the same plain form, except that a `$` stands for the end of the message.
  const lines = Object.values(lists).flat().map((line) => line.replace(/ى/g, "ي").replace(/ة/g, "ه").normalize("NFC").replace(/\$/g, "(?= $)"));
  const all = new RegExp(`(?<= )(?:${lines.join("|")})(?= )`, "u");
  return (said) => all.test(` ${said} `);
};

const distress = matcher(DISTRESS);
const leave = matcher(LEAVE);
const sendAgain = matcher(SEND_AGAIN);

export function hear(text: string): Heard {
  const said = plain(text);
  return { distress: distress(said), leave: leave(said), sendAgain: sendAgain(said) };
}

/** A question by how it opens, for one typed without its mark. "What I want is …" is a wish, so "what" needs more. */
const ASKS = /^(?:(?:ok|okay|so|and|but|hey|hi|guys|also|@[a-z0-9_]+)[,:]? +)*(?:(?:should|shall|can|could|would|will|do|does|did|is|are|am|may|might) (?:we|i|you|they|he|she|it|the|this|that|our)(?![a-z])|(?:what|why|how|which|who|where) (?:do|does|did|is|are|am|should|shall|can|could|would|will|about)(?![a-z]))/;

/** Whether any sentence of these words asks something. What asks wishes for nothing, so a doubt says yes. */
export function asksSomething(text: string): boolean {
  if (/[?？؟¿]/u.test(text)) return true;
  return sentences(text).some(({ start, end }) => ASKS.test(text.slice(start, end).toLowerCase().replace(/’/g, "'")));
}
