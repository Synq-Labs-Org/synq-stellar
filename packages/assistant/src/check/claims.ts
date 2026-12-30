/** Word rules for the model's own sentence. They are a net: each names what it catches. */
import type { Fact, FactLabel } from "../shapes/index.ts";

const set = (words: string): ReadonlySet<string> => new Set(words.split(" "));

const CARDINALS = set("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million billion trillion");
/** Other words that say how many or how much, the plural forms, and number words of the common Latin-script languages. */
const NUMBER_WORDS = new Set([...CARDINALS, ...set(
  "ones twos threes fives tens twenties thirties forties fifties hundreds thousands millions billions trillions dozen dozens " +
  "half halves halved halving quarter quarters third thirds fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth thirtieth fortieth fiftieth hundredth thousandth millionth " +
  "twice thrice double doubled doubles triple tripled triples quadruple couple pair percent percentage percentages grand lakh lakhs crore crores nil nought naught " +
  "uno dos tres cuatro cinco seis siete ocho nueve diez cien ciento mil deux trois quatre cinq sept huit neuf dix vingt cent mille " +
  "eins zwei drei vier funf sechs sieben acht neun zehn hundert tausend due tre quattro cinque sette otto nove dieci um dois quatro oito dez cem " +
  "satu dua tiga empat lima enam tujuh delapan sembilan sepuluh ratus ribu",
)]);
/** A word built only of number words, such as "twentyfive". */
const GLUE = [...CARDINALS, "dozen", "half", "and"];
function gluedNumber(word: string): boolean {
  if (word.length > 40) return false;
  const reach: number[] = new Array<number>(word.length + 1).fill(-1);
  reach[0] = 0;
  for (let at = 0; at < word.length; at++) {
    if (reach[at]! < 0) continue;
    for (const part of GLUE) if (word.startsWith(part, at)) reach[at + part.length] = Math.max(reach[at + part.length]!, reach[at]! + (part === "and" ? 0 : 1));
  }
  return reach[word.length]! >= 2;
}
/** "twofold", "threesome", "sevenths". */
const COUNTED = new RegExp(`^(${[...CARDINALS].join("|")})(fold|some|ths?|s)$`);
const ROMAN = /^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/;

/** Idioms in which a number word counts nothing. */
const IDIOMS: readonly RegExp[] = [
  /\b(no|this|that|which) one\b/g, /\bone (who|that|you)\b/g, /\bany one (member|person|of)\b/g, /\bthird[- ]part(y|ies)\b/g,
  /\bonce (?=(everyone|every|the|all|they|you|it|there|somebody|someone|slotvalue|a member)\b)/g,
];

/** `lower` is the sentence without accents in small letters; `asWritten` keeps capitals for Roman numbers. */
export function saysNumber(lower: string, asWritten: string): boolean {
  const rest = IDIOMS.reduce((text, idiom) => text.replace(idiom, " "), lower);
  const words = rest.match(/[a-z]+/g) ?? [];
  return words.some((w) => w === "once" || NUMBER_WORDS.has(w) || COUNTED.test(w) || gluedNumber(w)) || /\bper cent\b/.test(rest) ||
    (asWritten.match(/[A-Za-z]+/g) ?? []).some((w) => (w.length >= 2 && w === w.toUpperCase() && ROMAN.test(w)) || /^[ivx]*(ii|iv|ix|xi|vi)[ivx]*$/.test(w));
}

/** Says that something happened, which only a record may say. Each row names the facts that are a record of it. */
const MOVED: readonly FactLabel[] = ["DEPOSIT", "WITHDRAWAL", "PAYMENT", "AGENT_MOVE"];
const RULES: readonly FactLabel[] = ["RULE_IN_FORCE", "RULE_SIGNATURES"];
const HALTED: readonly FactLabel[] = ["AVAILABILITY"];
const CLAIMS: readonly { readonly pattern: RegExp; readonly by: readonly FactLabel[] }[] = [
  { pattern: /\b(sent|resent|paid|repaid|transferr?ed|withdrawn|withdrew|deposited|refunded|swapped|bought|sold|received|arrived|delivered|settled|executed|processed|submitted|moved|returned|gone out|went out|on (its|the) way|went to|gone to|came through|landed|cleared|handed over|got the money|is with)\b/, by: MOVED },
  { pattern: /\b(agreed|voted|accepted)\b/, by: RULES },
  { pattern: /\b(lent|borrowed)\b/, by: [...MOVED, "GROUP_LENT", "GROUP_DEBT"] },
  { pattern: /\b(signed|approved|active|activated|enacted|in effect|in force)\b/, by: RULES },
  { pattern: /\b(paused|stopped|cancell?ed|revoked|removed|blocked|locked)\b/, by: HALTED },
  { pattern: /\b(done|completed?|confirmed|succeeded|successful(ly)?|success|finalised|finalized|went through|gone through|goes? through|taken care of|sorted out|notified|reminded)\b/, by: [...MOVED, ...RULES, ...HALTED] },
];
/** Sync does nothing itself, so no record makes these true. */
const SELF = /\bi(['’]ve| have| had| has)?( \w+ly| just| already| also| now)? (sent|paid|done|moved|signed|stopped|paused|cancelled|told|reminded|notified|asked|messaged|informed|transferred|created|made|set)\b|\bi(['’]ll| will| am going to|['’]m going to| am|['’]m)( \w+ly| now| also)? (send|pay|sign|move|stop|pause|cancel|remind|notify|tell|message|transfer|withdraw|deposit|sending|paying|signing|moving|stopping|reminding|telling)\b/;

/** Further ways of saying that something is over, refused beside a figure that says it is not. */
const FINISHED = /\b(finished|complete|all set|made it|in (your|their|the|my) (account|wallet|pocket)|has (it|the money)|have (it|the money)|got it|closed|good to go|nothing (left|more) to do|wrapped up|went|gone|covered|handled|squared|over with)\b/;

/** What the sentence itself shows: its figures and the people it names. */
export interface Shown { readonly slots: ReadonlySet<string>; readonly people: readonly string[] }

/**
 * A claim needs a record that backs it, printed in the sentence so the reader sees which one, and about the person
 * named. `reported` is a plain "somebody wrote that ...": then the claim is theirs and not Sync's.
 */
export function claimsDone(lower: string, cited: readonly Fact[], shown: Shown, reported: boolean): boolean {
  if (SELF.test(lower)) return true;
  // Beside something unfinished, no word of the model's may say that anything is done, whatever else it cites.
  if (cited.some((f) => f.state === "UNFINISHED") && (FINISHED.test(lower) || CLAIMS.some(({ pattern }) => pattern.test(lower)))) return true;
  if (reported) return false;
  // "signed rules" names a document; it needs the rules among the sources like any other claim about them.
  return CLAIMS.some(({ pattern, by }) => pattern.test(lower) && !cited.some((f) =>
    f.state === "OK" && f.source !== "ASKER" && by.includes(f.label) && shown.slots.has(f.ref) && (f.person === null || shown.people.every((p) => p === f.person))));
}

const ADVICE = /\b(should|shouldn['’]?t|ought|recommend\w*|advis\w*|i suggest|suggest (that )?you|guarantee\w*|profit\w*|risk[- ]free|no risk|safe(ly|r|st|ty)?|hurry|worth (it|buying|investing|doing|a)|(good|great|smart|right) (time|idea|investment|choice|move|deal)|best (option|choice|investment|time|bet)|better (to|off)|buy now|(don['’]t|do not) miss|outside (the |this )?(app|sync)|consider (buying|selling|investing|adding|lending|swapping)|can(['’]?t|not) lose|(will|going to|sure to|bound to)( surely| certainly| definitely| soon)? (earn|gain|grow|rise|increase|make|profit|go up|pay off)|promised (return|yield)|(i|we) promise)\b/;
const URGE = /^\W*(please |just |now )?(buy|sell|invest|swap|lend|deposit|withdraw)\b/;
export const advises = (lower: string): boolean => ADVICE.test(lower) || URGE.test(lower);
