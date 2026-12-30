/**
 * What never leaves as it was written: secrets, card numbers, emails, phone numbers, ledger addresses and links.
 * Every pattern starts at a boundary and repeats a bounded or unambiguous thing, so none can hang on hostile text.
 */

export const SECRET = "[secret removed]";

/** Keeps "address 1" the same for the same address through one turn. */
export function createNumbering() {
  const seen = new Map<string, string>();
  const counts = new Map<string, number>();
  return (what: "address" | "transaction", value: string): string => {
    const key = `${what}:${value.toLowerCase()}`;
    let name = seen.get(key);
    if (name === undefined) {
      const n = (counts.get(what) ?? 0) + 1;
      counts.set(what, n);
      seen.set(key, (name = `${what} ${n}`));
    }
    return name;
  };
}
export type Numbering = ReturnType<typeof createNumbering>;

const STELLAR_SECRET = /(?<![A-Za-z0-9])S[A-Z2-7]{55}(?![A-Za-z0-9])/gi;
const ADDRESS = /(?<![A-Za-z0-9])(?:[GC][A-Z2-7]{55}|M[A-Z2-7]{68}|0x[0-9a-f]{40})(?![A-Za-z0-9])/gi;
const HASH = /(?<![A-Za-z0-9])(?:0x)?[0-9a-f]{64}(?![A-Za-z0-9])/gi;
const TOKEN_PREFIX = /(?<![A-Za-z0-9_-])(?:sk|pk|rk|ghp|gho|xoxb|xoxp|AKIA|eyJ)[A-Za-z0-9_.-]{12,}/g;
const LONG_TOKEN = /(?<![A-Za-z0-9_+=-])[A-Za-z0-9_+=-]{32,}/g;
const CODE = /(?<![A-Za-z])((?:code|otp|pin|passcode)(?![A-Za-z])[^\n\d]{0,16})\d{4,8}(?!\d)/gi;
const CARD = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;
/** A link with a scheme, an email, or a bare host. One pattern, so that what one of them writes is not read again. */
const LINK_OR_EMAIL = new RegExp([
  String.raw`((?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{1,20}:\/\/|(?<![a-z0-9])www\.)[^\s<>"']+)`,
  String.raw`((?<![\p{L}\p{N}_.%+-])[\p{L}\p{N}_.%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,8})`,
  String.raw`((?<![\p{L}\p{N}_.@-])(?:[\p{L}\p{N}-]{1,63}\.){1,8}(?:com|org|net|io|xyz|app|co|me|world|link|ly|gg|info|dev|finance|money|in|uk|de|ru|cn|ai|so|sh)(?![\p{L}\p{N}_-])(?:[/?#:][^\s<>"']*)?)`,
].join("|"), "giu");
const PHONE = /(?<![\p{L}\p{N}_+.])\+?\(?\d(?:[ ().-]{0,2}\d){7,17}(?![\p{L}\p{N}_])/gu;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

const hostOf = (link: string): string => {
  const rest = link.replace(/^[a-z][a-z0-9+.-]{1,20}:\/\//i, "");
  const host = rest.split(/[/?#\\]/, 1)[0]!.split("@").pop()!.split(":")[0]!.toLowerCase().replace(/\.+$/, "");
  return /\p{L}/u.test(host) && host.includes(".") ? `link to ${host}` : "link";
};

const phone = (found: string): string => {
  const digits = found.replace(/\D/g, "").length;
  if (digits > 15 || /^\d{4}-\d{2}-\d{2}/.test(found)) return found;
  // A full stop between digits is far more often an amount than a phone number.
  return found.startsWith("+") || (digits >= 10 && !found.includes(".")) ? "[phone]" : found;
};

/**
 * Recovery words: twelve or more short words in a row with nothing else between them. We have no word list, so this
 * is by shape. Common words that are not on any recovery list end a run.
 */
const ORDINARY = new Set(["the", "and", "for", "are", "was", "but", "not", "its", "has", "had", "our", "were", "been", "does", "did", "his", "her", "their", "them", "from", "really", "thanks"]);
function recoveryWords(text: string): string {
  const spans: [number, number][] = [];
  let count = 0;
  let start = 0;
  let end = 0;
  const close = () => { if (count >= 12) spans.push([start, end]); count = 0; };
  for (const m of text.matchAll(/[^\s,]+/g)) {
    if (/^\d{1,2}[.):]?$/.test(m[0])) continue;
    const word = /^(?:\d{1,2}[.):])?([a-z]{3,8})$/i.exec(m[0])?.[1];
    if (word === undefined || ORDINARY.has(word.toLowerCase())) { close(); continue; }
    if (count === 0) start = m.index;
    end = m.index + m[0].length;
    count++;
  }
  close();
  let out = "";
  let done = 0;
  for (const [from, to] of spans) { out += text.slice(done, from) + SECRET; done = to; }
  return out + text.slice(done);
}

export function hidePrivate(text: string, number: Numbering): string {
  return recoveryWords(text)
    .replace(STELLAR_SECRET, SECRET)
    .replace(LINK_OR_EMAIL, (found: string, _link, email: string | undefined) => (email === undefined ? hostOf(found) : "[email]"))
    .replace(ADDRESS, (a) => number("address", a))
    .replace(HASH, (h) => number("transaction", h))
    .replace(TOKEN_PREFIX, SECRET)
    .replace(LONG_TOKEN, (t) => (/\d/.test(t) && /[A-Za-z]/.test(t) ? SECRET : t))
    .replace(CODE, `$1${SECRET}`)
    .replace(CARD, (c) => (luhn(c.replace(/\D/g, "")) ? SECRET : c))
    .replace(PHONE, phone);
}
