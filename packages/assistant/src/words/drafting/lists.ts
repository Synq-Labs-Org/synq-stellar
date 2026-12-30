/**
 * Words that stop a form from being filled, in the languages of `../lists.ts`. A word here is only ever a reason to
 * fill less, so doubtful ones are in. NOT CHECKED BY A NATIVE SPEAKER beyond English.
 */
import { plain } from "../index.ts";

/** A pattern of whole words over the plain form of a text. A `+` at the end of an entry takes any ending. */
export const anyOf = (...lists: readonly (readonly string[])[]): RegExp => {
  const words = lists.flat().map((word) => {
    const open = word.endsWith("+");
    const said = plain(open ? word.slice(0, -1) : word);
    return open ? `${said}[\\p{L}\\p{M}]*` : said;
  });
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${words.join("|")})(?![\\p{L}\\p{M}\\p{N}])`, "u");
};

const NOT = [
  "no", "not", "never", "none", "nobody", "nothing", "nor", "neither", "dont", "don't", "doesnt", "didnt", "cant", "cannot",
  "wont", "wouldnt", "shouldnt", "couldnt", "isnt", "arent", "wasnt", "aint", "without", "stop", "cancel", "avoid", "refuse",
  "nunca", "jamás", "ni", "tampoco", "sin",
  "não", "nem", "sem", "jamais",
  "ne", "pas", "aucun", "aucune", "sans",
  "नहीं", "नही", "मत", "न", "बिना",
  "வேண்டாம்", "இல்லை", "கூடாது", "அல்ல", "இல்லாமல்",
  "لا", "لن", "لم", "ليس", "ليست", "ما", "بدون", "دون", "عدم",
  "jangan", "tidak", "tak", "bukan", "belum", "tanpa",
];
const IF = [
  "if", "when", "whenever", "after", "before", "until", "till", "once", "unless", "provided", "providing", "assuming", "given",
  "case", "as long", "as soon", "only", "depends", "depending", "maybe", "perhaps", "might", "may be", "later", "then",
  "si", "cuando", "después", "despues", "antes", "hasta", "mientras", "siempre que", "a menos", "quizás", "luego",
  "se", "quando", "depois", "até", "enquanto", "caso", "desde que", "talvez",
  "lorsque", "quand", "après", "avant", "jusqu+", "sauf", "tant que", "peut être", "s'il", "s'ils",
  "अगर", "यदि", "जब", "जबतक", "बाद", "पहले", "तक", "तो", "शायद",
  "என்றால்", "ஆனால்", "பிறகு", "முன்", "பின்", "போது", "வரை", "ஒருவேளை", "ஆனா",
  "اذا", "إذا", "لو", "ان", "إن", "عندما", "لما", "بعد", "قبل", "حتى", "الا", "إلا", "طالما", "ربما",
  "kalau", "jika", "bila", "apabila", "setelah", "sesudah", "sebelum", "sampai", "asalkan", "selama", "mungkin", "nanti",
];
const ASKS = [
  "should", "shall", "would", "could", "what", "why", "how", "whether", "which", "who", "did", "does", "is it", "are we",
  "deberia", "debo", "qué", "cómo", "por qué",
  "devo", "deveria", "como", "porque",
  "devrais", "devrait", "dois je", "comment", "pourquoi", "est ce",
  "क्या", "क्यों", "कैसे", "चाहिए क्या",
  "என்ன", "ஏன்", "எப்படி", "வேண்டுமா", "லாமா",
  "هل", "لماذا", "كيف", "ماذا",
  "apakah", "haruskah", "kenapa", "bagaimana",
];
const REPORTS = [
  "said", "says", "say that", "wrote", "writes", "asked", "asks", "told", "tells", "tell", "claims", "according",
  "dijo", "dice", "escribió", "según",
  "disse", "diz", "escreveu", "segundo",
  "dit", "écrit", "selon", "demandé",
  "कहा", "बोला", "लिखा",
  "சொன்னார்", "சொன்னான்", "சொன்னாள்", "என்றார்",
  "قال", "قالت", "يقول", "كتب",
  "bilang", "kata", "katanya", "menurut",
];

export const NEGATION = anyOf(NOT);
export const CONDITION = anyOf(IF);
export const ASKING = anyOf(ASKS);
export const REPORTED = anyOf(REPORTS);
/** Tamil says "if" with an ending: "அனுப்பினால்". */
export const TAMIL_IF = /[\p{Script=Tamil}]{2,}ால்(?![\p{L}\p{M}])/u;

/** Condition, denial, question or somebody else's words: whatever is wished here is not wished plainly. */
export function doubtfulWords(text: string): boolean {
  const said = plain(text);
  return NEGATION.test(said) || CONDITION.test(said) || ASKING.test(said) || REPORTED.test(said) || TAMIL_IF.test(said)
    || /[?？؟"“”«»„‟]|(?:^|\n)\s*>/u.test(text);
}

export const NUMBER_WORDS = anyOf([
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen",
  "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty",
  "ninety", "hundred", "thousand", "million", "dozen", "couple",
  "diez", "veinte", "treinta", "cuarenta", "cincuenta", "cien", "mil",
  "dez", "vinte", "trinta", "quarenta", "cinquenta", "cem",
  "dix", "vingt", "trente", "quarante", "cinquante", "cent", "mille",
  "दस", "बीस", "तीस", "चालीस", "पचास", "सौ", "हज़ार",
  "பத்து", "இருபது", "முப்பது", "நாற்பது", "ஐம்பது", "நூறு", "ஆயிரம்",
  "عشرة", "عشرون", "ثلاثون", "أربعون", "خمسون", "مئة", "ألف",
  "sepuluh", "puluh", "ratus", "seratus", "ribu",
]);
export const HALF = anyOf(["half", "mitad", "metade", "moitié", "la moitié", "आधा", "आधी", "பாதி", "نصف", "النصف", "setengah", "separuh"]);
export const QUARTER = anyOf(["quarter", "cuarta parte", "cuarto", "un quart", "चौथाई", "கால்வாசி", "ربع", "seperempat"]);
export const OTHER_FRACTION = anyOf(["third", "thirds", "fifth", "double", "triple", "tercio", "terço", "tiers", "तिहाई", "ثلث", "sepertiga"]);
export const PERCENT_SAID = /[%٪％]|(?<![\p{L}\p{M}])(?:percent|per ?cent|pct|por ciento|por cento|pour ?cent|प्रतिशत|फीसदी|சதவீதம்|சதவிகிதம்|بالمئة|بالمائة|في المئة|persen)/u;

/** What a rule is about. */
export const CASH = anyOf(["cash", "liquid", "liquidity", "efectivo", "líquido", "liquide", "liquidez", "caixa", "espèces", "नकद", "कैश", "ரொக்கம்", "نقد", "نقدا", "النقد", "سيولة", "tunai"]);
export const POOLED = anyOf(["pool", "pools", "lend", "lends", "lending", "lent", "fondo", "prestar", "presta", "emprestar", "prêter", "prêt", "पूल", "उधार", "குளம்", "கடன்", "مجمع", "إقراض", "pinjam", "pinjamkan", "kolam"]);
export const AT_ONCE = anyOf(["at once", "at a time", "per move", "one move", "a move", "per action", "each time", "per time", "per transaction", "one go", "in one", "de una vez", "a la vez", "de uma vez", "à la fois", "d'un coup", "एक बार", "ஒரே நேரத்தில்", "ஒரு முறை", "في المرة", "sekali"]);
export const PERIOD = anyOf(["day", "days", "daily", "week", "weeks", "weekly", "period", "periods", "month", "monthly", "día", "días", "diario", "semana", "semanal", "mes", "dia", "dias", "diário", "mês", "jour", "jours", "semaine", "mois", "दिन", "रोज़", "रोज", "हफ्ते", "सप्ताह", "நாள்+", "தினமும்", "வாரம்+", "يوم", "يوما", "يوميا", "اليوم", "أسبوع", "hari", "harian", "minggu"]);
export const IN_TOTAL = anyOf(["total", "totals", "altogether", "in all", "overall", "budget", "en total", "no total", "au total", "कुल", "மொத்தம்", "مجموع", "الإجمالي", "إجمالا", "keseluruhan", "totalnya"]);
export const AGENT = anyOf(["agent", "agents", "bot", "agente", "एजेंट", "முகவர்+", "وكيل", "الوكيل", "agen"]);
/** Words that change a figure somebody else named, with no word for the rule itself. */
export const REVISE = anyOf([
  "limit", "limits", "cap", "max", "maximum", "min", "minimum", "at most", "at least", "up to", "no more", "instead", "rather",
  "make it", "change it", "keep it", "too much", "too high", "too low", "less", "more", "lower", "higher", "not that", "lets do",
  "let's do", "i say", "vote", "límite", "máximo", "mejor", "limite", "melhor", "plutôt", "सीमा", "வரம்பு", "حد", "batas",
]);
export const MONEY_WORDS = anyOf(["usdc", "xlm", "money", "funds", "coins", "dollar", "dollars", "bucks", "dinero", "plata", "dinheiro", "argent", "पैसा", "पैसे", "रुपये", "பணம்", "مال", "المال", "نقود", "فلوس", "uang"]);
export const DAYS_SAID = anyOf(["day", "days", "week", "weeks", "month", "months", "días", "dias", "semanas", "jours", "semaines", "दिन", "நாள்+", "நாட்கள்", "يوم", "أيام", "hari", "minggu"]);
