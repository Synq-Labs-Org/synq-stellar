/**
 * A payment, a request for money or adding money, read from the asker's own present question and from nothing else.
 * Any condition, denial, doubt, time or quoted word gives no draft. A field is filled only where every word of the
 * question is on a list, so that no word this code does not know can have changed what is meant.
 */
import { plainAmount, onlyListedWords, wholeFigureAsked } from "../../shapes/amounts.ts";
import { amountInWords } from "../../shapes/drafts.ts";
import type { Coin } from "../../shapes/facts.ts";
import { mentions } from "../../shapes/words.ts";
import { plain } from "../index.ts";
import { anyOf, ASKING, CONDITION, HALF, MONEY_WORDS, NEGATION, NUMBER_WORDS, QUARTER, REPORTED, TAMIL_IF } from "./lists.ts";

export type ActionKind = "PAYMENT" | "REQUEST" | "DEPOSIT";
type Empty<W extends string> = { readonly filled: false; readonly why: W };
export type PersonRead = { readonly filled: true; readonly username: string; readonly words: string } | Empty<"NOT_NAMED" | "SEVERAL" | "UNSURE">;
export type CoinRead = { readonly filled: true; readonly asset: Coin; readonly words: string } | Empty<"NOT_NAMED" | "SEVERAL" | "UNSURE">;
export type AmountRead =
  | { readonly filled: true; readonly source: "WORDS"; readonly atoms: string; readonly words: string }
  /** "All of it": the figure is read from the asker's own balance when the form is opened. */
  | { readonly filled: true; readonly source: "BALANCE"; readonly words: string }
  | Empty<"NOT_NAMED" | "UNSURE" | "NO_COIN" | "PUBLIC_ALL">;
export interface ActionRead {
  readonly kind: ActionKind;
  /** Null for adding money to the group. */
  readonly person: PersonRead | null;
  readonly coin: CoinRead;
  readonly amount: AmountRead;
}

const VERBS: Readonly<Record<ActionKind, readonly string[]>> = {
  PAYMENT: [
    "send", "pay", "transfer",
    "envía", "enviar", "manda", "mandar", "mándale", "envíale", "paga", "pagar", "págale", "transfiere", "transferir",
    "envie", "mande", "pague", "transfira", "envoie", "envoyer", "paie", "paye", "payer", "transfère", "transférer", "vire",
    "भेजो", "भेजें", "भेज", "भेजना", "भेजिए", "चुकाओ", "அனுப்பு", "அனுப்புங்கள்", "அனுப்பவும்", "செலுத்து",
    "أرسل", "ارسل", "ادفع", "حول", "حوّل", "kirim", "kirimkan", "bayar", "bayarkan",
  ],
  REQUEST: [
    "ask", "request",
    "pide", "pídele", "pedir", "solicita", "solicitar", "peça", "solicite", "demande", "demander",
    "मांगो", "माँगो", "मांगें", "கேள்", "கேளுங்கள்", "اطلب", "أطلب", "minta", "tagih",
  ],
  DEPOSIT: [
    "put", "add", "deposit",
    "deposita", "depositar", "añade", "agrega", "mete", "pon", "deposite", "adicione", "coloque", "dépose", "déposer",
    "ajoute", "mets", "जमा", "डालो", "डालें", "போடு", "சேர்", "أودع", "اودع", "أضف", "اضف", "ضع",
    "masukkan", "setor", "setorkan", "tambah", "tambahkan", "taruh",
  ],
};
const VERB_OF = (Object.keys(VERBS) as ActionKind[]).map((kind) => [kind, anyOf(VERBS[kind])] as const);

/** What a form is never filled for, and the times that make a wish something other than "now". */
const NEVER = anyOf([
  "rule", "rules", "limit", "invoice", "invoices", "bill", "bills", "owe", "owes", "owed", "repay", "refund", "back", "off",
  "leave", "withdraw", "withdrawal", "take", "out", "stop", "pause", "remove", "delete", "passkey", "password", "bridge", "chain",
  "ethereum", "base", "solana", "arbitrum", "polygon", "invite", "invitation", "member", "members", "contact", "friend", "agent", "bot",
  "swap", "exchange", "convert", "buy", "sell", "lend", "borrow", "loan", "pool", "wallet", "account", "address", "me", "accept",
  "decline", "approve", "cancel",
  "every", "each", "daily", "weekly", "monthly", "yearly", "recurring", "schedule", "tomorrow", "tonight", "today", "next", "week",
  "month", "year", "day", "days", "hour", "hours", "minute", "minutes", "at", "on", "soon", "first", "end", "start", "noon",
  "midnight", "morning", "evening", "night", "pm", "am", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "weekend", "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december",
  "factura", "devolver", "devuelve", "retirar", "retira", "sacar", "saca", "salir", "parar", "cambiar", "comprar", "vender", "prestar",
  "fatura", "devolva", "retire", "sair", "trocar", "vende", "facture", "rembourser", "rembourse", "retirer", "quitter", "arrêter",
  "échanger", "acheter", "vendre", "वापस", "निकालो", "छोड़ो", "बदलो", "कल", "रोज़", "திருப்பி", "எடு", "நாளை", "فاتورة", "اسحب", "أرجع",
  "غدا", "كل", "tagihan", "kembali", "kembalikan", "tarik", "keluar", "tukar", "besok", "setiap", "lusa",
]);
const SWAPPING = anyOf(["swap", "exchange", "convert", "cambia", "cambiar", "troca", "trocar", "échange", "échanger", "बदलो", "மாற்று", "بدل", "tukar"]);
/** "turn my XLM into USDC": both coins named, so that "turn the chat into rules" is no swap. */
const TURN_INTO = /(?<![\p{L}\p{N}])(?:turn|change) (?:[^ ]+ ){0,4}(?:usdc|xlm) (?:in)?to (?:usdc|xlm)(?![\p{L}\p{N}])/u;
const MONEY_SIGN = anyOf(["all", "everything", "balance", "todo", "tudo", "tout", "सब", "எல்லா", "كل", "semua"]);

const TO_SYNC = /^\s*@sync(?![a-z0-9_])[\s,:]*/i;
const GREETING = "hey|hi|ok|okay|please|pls|now|so";
const POLITE = "can you|could you|would you|will you";
const WISHING = "i want to|i need to|i wanna|i would like to|i'd like to|help me|let me|let's|lets";
/** What may stand before the verb of an English ask. */
const LEAD = new RegExp(`^(?:(?:${GREETING}|${POLITE}|${WISHING})[,]? +)*`, "i");
const ENGLISH = ["send", "pay", "transfer", "ask", "request", "add", "deposit", "put"];
const GROUP_TARGET = /(?<![a-z])(?:in ?to|in|to) (?:the |our |my )?(?:group|pot)(?![a-z])/i;

/** Text nobody can see all of is not read: hidden marks, and anything set as somebody else's words. */
const unreadable = (question: string): boolean =>
  /[\p{Cc}\p{Cf}]/u.test(question.replace(/[\n\r\t]/g, "")) || /["“”«»„‟`]|(?:^|\n)\s*>/u.test(question);

/** Null: no draft. */
export function readAction(question: string, inPrivate: boolean): ActionRead | null {
  if (unreadable(question)) return null;
  const asked = question.replace(TO_SYNC, "").replace(/’/g, "'").trim();
  const lead = LEAD.exec(asked)![0];
  const rest = asked.slice(lead.length);
  // The polite asking and "help me" are not doubts; everything after them is read for one.
  const said = plain(rest);
  if (NEGATION.test(said) || CONDITION.test(said) || ASKING.test(said) || REPORTED.test(said) || TAMIL_IF.test(said) || NEVER.test(said)) return null;
  if (/[?？؟]/u.test(asked) && !new RegExp(`(?:^|[, ])(?:${POLITE}) `, "i").test(lead)) return null;

  const kinds = VERB_OF.flatMap(([kind, re]) => (re.test(said) ? [kind] : []));
  if (kinds.length !== 1) return null;
  const moneyNamed = /[\p{Nd}$€£₹]/u.test(rest) || MONEY_WORDS.test(said) || MONEY_SIGN.test(said) || HALF.test(said)
    || QUARTER.test(said) || NUMBER_WORDS.test(said);
  if (!moneyNamed) return null;

  const first = /^[a-z]+/i.exec(rest)?.[0].toLowerCase() ?? "";
  const anyEnglish = ENGLISH.some((verb) => new RegExp(`(?<![\\p{L}\\p{N}@_])${verb}(?![\\p{L}\\p{N}_])`, "iu").test(rest));
  // An English verb must open the ask. "The plan is to send" asks for nothing.
  if (anyEnglish && !ENGLISH.includes(first)) return null;

  let kind = kinds[0]!;
  const others = mentions(asked).filter((m) => m.username !== "sync");
  if (kind === "PAYMENT" && others.length === 0 && GROUP_TARGET.test(rest)) kind = "DEPOSIT";
  if (kind === "DEPOSIT" && others.length > 0) return null;

  const understood = anyEnglish && onlyListedWords(asked);
  const unsure = { filled: false, why: "UNSURE" } as const;

  // An "@" that is no username, such as one with a look-alike letter, is not the same as naming nobody.
  const nobody: PersonRead = /@(?!sync(?![a-z0-9_]))/i.test(asked) ? unsure : { filled: false, why: "NOT_NAMED" };
  const person = ((): PersonRead | null => {
    if (kind === "DEPOSIT") return null;
    if (!understood) return others.length === 0 ? nobody : unsure;
    const [one, two] = others;
    if (!one) return nobody;
    if (two) return { filled: false, why: "SEVERAL" };
    // "from @lea" is not whom to pay, and "for @lea" is not whom to ask.
    const before = asked.slice(0, one.span.start);
    const points = kind === "PAYMENT" ? /(?<![a-z])(?:send|pay|transfer|to) *$/i : /(?<![a-z])(?:ask|request|from) *$/i;
    return points.test(before) ? { filled: true, username: one.username, words: asked.slice(one.span.start, one.span.end) } : unsure;
  })();

  const coins = [...new Set([...asked.matchAll(/(?<![\p{L}\p{N}@_])(usdc|xlm)(?![\p{L}\p{N}_])/giu)].map((m) => m[1]!.toUpperCase() as Coin))];
  const coin = ((): CoinRead => {
    if (coins.length === 0) return { filled: false, why: "NOT_NAMED" };
    if (coins.length > 1) return { filled: false, why: "SEVERAL" };
    if (!understood) return unsure;
    return { filled: true, asset: coins[0]!, words: new RegExp(coins[0]!, "i").exec(asked)![0] };
  })();

  const amount = ((): AmountRead => {
    const digits = /\p{Nd}/u.test(rest);
    if (!understood) return unsure;
    if (wholeFigureAsked(asked, "YOUR_BALANCE")) {
      if (!coin.filled) return { filled: false, why: "NO_COIN" };
      if (!inPrivate) return { filled: false, why: "PUBLIC_ALL" };
      const phrase = /(?:everything|(?:all (?:of )?)?my (?:whole )?balance|all (?:of )?my (?:usdc|xlm)(?: balance)?)/i.exec(asked)![0];
      return { filled: true, source: "BALANCE", words: phrase };
    }
    const found = plainAmount(asked);
    const atoms = found === null ? null : amountInWords(found.words);
    if (found === null || atoms === null) return digits ? unsure : { filled: false, why: "NOT_NAMED" };
    if (!coin.filled || (found.coin !== null && found.coin !== coin.asset)) return { filled: false, why: "NO_COIN" };
    const behind = new RegExp(`^ *${coin.asset}(?![a-z])`, "i").exec(asked.slice(found.span.end))?.[0] ?? "";
    return { filled: true, source: "WORDS", atoms, words: asked.slice(found.span.start, found.span.end + behind.length) };
  })();

  return { kind, person, coin, amount };
}

/** A swap is asked for, plainly. The test version of the app does none, and code says so. */
export function asksSwap(question: string): boolean {
  const said = plain(question.replace(TO_SYNC, ""));
  return (SWAPPING.test(said) || TURN_INTO.test(said)) && !NEGATION.test(said) && !CONDITION.test(said) && !REPORTED.test(said);
}
