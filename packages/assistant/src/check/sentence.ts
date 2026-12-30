/** What the model's own words in one sentence may hold. Figures and names stand only in slots. */
import { SLOT_PATTERN, type CheckFailureCode, type Fact } from "../shapes/index.ts";
import { advises, claimsDone, saysNumber } from "./claims.ts";
import { inClosedForm } from "./form.ts";
import { isEnglishWord } from "./vocabulary.ts";

const UNSEEN = /[\p{Cc}\p{Cs}\p{Co}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
/** Everything an English sentence is written with. Anything else is refused. */
const ALLOWED = /[\p{Script=Latin}\p{M} .,;:'’‘"“”!?()\-–—…&/]/u;
const MARKUP = /[<>|~^\\`*_[\]{}@]/u;
const FIGURE = /[\p{N}\p{Sc}\p{Sm}%‰‱#٪]/u;
const DOMAIN = /[\p{L}\p{N}-]{2,}\.\p{L}{2,}|\/\/|\bwww\b|\bhttps?\b|\bmailto\b|\bdot (com|org|net|io|xyz|app)\b|\p{L}{30,}/iu;
/** The slot as the word rules see it. */
const SLOT_WORD = "slotvalue";
/** Stricter than `sentences`, which grows in doubt: here a doubtful mark refuses Claude's sentence. */
const PIECE = /(?:[^\n.!?…。！？]|[.!?…](?!\s|$))+[.!?…。！？]*|[.!?…。！？]+/gu;

export const hasUnseen = (text: string): boolean => UNSEEN.test(text);

/** The words that are not English are at most one in three. A sentence of one or two words has none. */
function isEnglish(lower: string): boolean {
  const words = (lower.match(/[a-z]+(['’][a-z]+)*/g) ?? []).filter((w) => w !== SLOT_WORD);
  return words.filter((w) => !isEnglishWord(w)).length <= Math.floor(words.length / 3);
}

const ownWords = (text: string): string => text.replace(SLOT_PATTERN, ` ${SLOT_WORD} `).replace(/[\n\r]/g, " ");
const abbreviations = (plain: string): string => plain.replace(/\be\.g\./gi, "eg").replace(/\bi\.e\./gi, "ie");
const unaccent = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
const small = (unaccented: string): string => unaccented.toLowerCase().replace(/\s+/g, " ");

/** Whether Sync may say this itself. Asked last, of a sentence that broke no other rule. */
export function mayBeSaid(text: string, cited: readonly Fact[], drafted: boolean): boolean {
  const slots = [...text.matchAll(SLOT_PATTERN)].map((m) => m[1]!);
  const figures = cited.filter((f) => slots.includes(f.ref));
  // Beside somebody's name only their own figures stand, so that nobody is given another's money or debt.
  if (slots.some((ref) => ref.startsWith("m_") && figures.some((f) => f.person !== ref))) return false;
  return inClosedForm(small(unaccent(abbreviations(ownWords(text).normalize("NFKC")))), figures, drafted);
}

/** `cited` are the facts among the sentence's sources, `reported` a plain "somebody wrote that ...". */
export function judgeSentence(text: string, cited: readonly Fact[], reported: boolean): Set<CheckFailureCode> {
  const found = new Set<CheckFailureCode>();
  if (/[\n\r]/.test(text)) found.add("NOT_ONE_SENTENCE");
  if (UNSEEN.test(text.replace(/[\n\r]/g, ""))) found.add("HIDDEN_CHARACTER");
  const own = ownWords(text);
  const plain = own.normalize("NFKC");
  for (const c of new Set(own + plain)) {
    if (MARKUP.test(c)) found.add("LINK_OR_MARKUP");
    else if (FIGURE.test(c)) found.add("DIGIT");
    else if (ALLOWED.test(c) || UNSEEN.test(c)) continue;
    else found.add(/[\p{L}\p{M}]/u.test(c) ? "LANGUAGE" : "LINK_OR_MARKUP");
  }
  const abbreviated = abbreviations(plain);
  if (DOMAIN.test(abbreviated)) found.add("LINK_OR_MARKUP");
  if ((abbreviated.match(PIECE) ?? []).filter((piece) => piece.trim() !== "").length !== 1) found.add("NOT_ONE_SENTENCE");
  const unaccented = unaccent(abbreviated);
  const lower = small(unaccented);
  if (saysNumber(lower, unaccented)) found.add("NUMBER_WORD");
  const slots = [...text.matchAll(SLOT_PATTERN)].map((m) => m[1]!);
  const shown = { slots: new Set(slots), people: slots.filter((ref) => ref.startsWith("m_")) };
  if (claimsDone(lower, cited, shown, reported)) found.add("DONE_WITHOUT_RECORD");
  if (advises(lower)) found.add("ADVICE_OR_PROMISE");
  if (!isEnglish(lower)) found.add("LANGUAGE");
  return found;
}
