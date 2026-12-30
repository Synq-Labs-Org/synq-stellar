/**
 * The card of one coin on the real market. Code decides which coin was meant, from the asker's own words: a full name of
 * a reviewed coin, or a whole address. Anything else gets the one fixed sentence, which repeats nothing of the question
 * but a whole pasted address. Every figure comes from the collector's records and is shown with its time, or is said to
 * be not known. A price is one feed's own figure, never an average.
 */
import type { CardDraft } from "@sync-stellar/assistant/check";
import { NO_RECORD, locate, type IssuerState, type ReasonCode } from "@sync-stellar/assistant/shapes";
import { lookBack, realMoney } from "@sync-stellar/intelligence";
import { falseCoins } from "@sync-stellar/assistant/clean";
import { findKnownCoin, KNOWN_COINS, type KnownCoin, type ReviewedIssuerFlags } from "@sync-stellar/registry/known-coins";
import type { CoinReading, DayRecord, Health, MarketRecords, PriceRow } from "./market-records.ts";
import { dateWords, dayDate, dayNumber, percentWords, priceWords, timeWords } from "./market-words.ts";
import { dailySeries } from "./look-back.ts";

/* ---- which coin ---- */

/** A whole address, with the code written before it, if any. */
const ADDRESS = /(?<![\p{L}\p{N}])(?:([^\s:/]{1,40}):)?([GC][A-Z2-7]{55})(?![\p{L}\p{N}])/gu;
/** Words that name what follows and are no coin's code. */
const LABEL = /^(?:issuer|address|addr|asset|contract|id)$/i;
/** Something that reads as an address: it starts as one and has a figure in it, and is long or cut with dots. */
const LIKE_ADDRESS = /(?<![\p{L}\p{N}])[GC][A-Z0-9]{3,}(?:(?:\.{2,}|…)[A-Z0-9]*)?/giu;

interface Pasted { readonly code: string | null; readonly address: string }
function pastedIn(question: string): Pasted[] {
  const found = new Map<string, Pasted>();
  for (const [, before, address] of question.matchAll(ADDRESS)) {
    const code = before === undefined || LABEL.test(before) ? null : before;
    if (!found.get(address!)?.code) found.set(address!, { code, address: address! });
  }
  return [...found.values()];
}
const holdsPartOfOne = (question: string): boolean =>
  [...question.replace(ADDRESS, " ").matchAll(LIKE_ADDRESS)].some(([m]) => /[0-9]/.test(m) && (/\.\.|…/.test(m) || m.length >= 12));

/** A word without the punctuation around it: "l'USDC" and "XLM's" too. */
const bare = (s: string) => s.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "").replace(/^[ld]['’](?=\p{L})/iu, "").replace(/['’]s$/iu, "").replace(/[\p{P}\p{S}]+$/gu, "");

/** The whole run around the words, without the punctuation of the sentence: "USDC.e" is not "USDC". */
function tokenAround(question: string, start: number, end: number): string {
  let from = start;
  let to = end;
  while (from > 0 && !/[\s/]/.test(question[from - 1]!)) from--;
  while (to < question.length && !/[\s/]/.test(question[to]!)) to++;
  return bare(question.slice(from, to));
}

const usable = (word: string, directory: readonly KnownCoin[]): KnownCoin | null => {
  const found = findKnownCoin(word, directory);
  return found.status === "FOUND" && found.coin.circle === "USABLE" ? found.coin : null;
};
function ofAddress({ code, address }: Pasted, directory: readonly KnownCoin[]): KnownCoin | null {
  const coin = usable(address, directory);
  return coin && (code === null || code.toUpperCase() === coin.code) ? coin : null;
}

type Said = "NAMED" | "MATCH" | "OTHER" | "PARTIAL";
type Ask = { readonly coin: KnownCoin; readonly said: Said } | { readonly coin: null; readonly address: string | null };

const shown = ({ code, address }: Pasted): string =>
  code !== null && address.startsWith("G") && /^[A-Za-z0-9]{1,12}$/.test(code) ? `${code}:${address}` : address;

/**
 * Words that name no coin. A phrase of these alone gets no card; any word beside them may be a coin's name, and then the
 * warning card stays. Never put here a word that makes another coin of a name, as "wrapped" or "new" would.
 */
const PLAIN_WORDS = new Set(("a an the this that these those it its is are was be am do does did has have had can could will would should may might must " +
  "what what's which who whom whose why when where how much many any some one ones other our we us i me my you your they them their " +
  "anyone anybody someone something everyone nobody ever and or not no yes but if of on in at to for from by with about than then now today tonight tomorrow next last week month year soon ever " +
  "tell show explain give know think say buy sell hold keep get put send freeze take back lose lost go going up down rise fall double triple " +
  "moon pump best better good bad safe real right true same worth price value cost much more less most least record reviewed " +
  "coin coins token tokens crypto cryptocurrency cryptocurrencies money asset issuer address addr contract id " +
  "moneda monedas moeda moedas münze münzen jeton jetons").split(" "));
/** The network's own name too: beside another coin's name it says where that coin is, and names nothing. */
const NETWORK = "stellar";

interface Named { readonly coins: readonly KnownCoin[]; readonly others: boolean; readonly cut: boolean }
/** What the words of a text name: reviewed coins, anything else that may be a coin, and a part of an address. */
function namedIn(text: string, directory: readonly KnownCoin[]): Named {
  // In a text all in capitals, capitals say nothing.
  const cased = /\p{Ll}/u.test(text);
  const raw = text.replace(ADDRESS, " ").split(/[\s/]+/).filter((word) => bare(word) !== "");
  const found = new Map<string, KnownCoin>();
  let others = false;
  let cut = false;
  let network = false;
  for (let i = 0; i < raw.length; i++) {
    const word = bare(raw[i]!);
    const small = word.toLowerCase();
    const pair = i + 1 < raw.length ? usable(`${word} ${bare(raw[i + 1]!)}`, directory) : null;
    const coin = pair ?? (small === NETWORK ? null : usable(word, directory));
    if (pair) i++;
    if (coin) { found.set(coin.id, coin); continue; }
    if (small === NETWORK) network = true;
    else if ([...word.matchAll(LIKE_ADDRESS)].some(([m]) => /[0-9]/.test(m) && (/\.\.|…/.test(m) || m.length >= 12))) cut = true;
    else if (falseCoins(word).length > 0 || findKnownCoin(word, directory).status !== "UNKNOWN" || raw[i]!.startsWith("$")
      || (cased && /^\p{Lu}{2,}$/u.test(word)) || (/\p{L}/u.test(word) && !/^\d+x$/.test(small) && !PLAIN_WORDS.has(small))) others = true;
  }
  const alone = network && found.size === 0 && !others ? usable(NETWORK, directory) : null;
  return { coins: alone ? [alone] : [...found.values()], others, cut };
}

export function whichCoins(question: string, words: string, directory: readonly KnownCoin[] = KNOWN_COINS):
  { readonly ok: true; readonly asks: readonly Ask[] } | { readonly ok: false; readonly code: ReasonCode } {
  const span = locate(question, words);
  if (span === null) return { ok: false, code: "NOT_YOUR_WORDS" };
  const pasted = pastedIn(question);
  // Two addresses are a comparison, which no card makes.
  if (pasted.length > 1) return { ok: false, code: "OUT_OF_RANGE" };
  const token = tokenAround(question, span.start, span.end);
  const one = pasted[0];
  const unknown: Ask = { coin: null, address: one ? shown(one) : null };
  if (one) {
    const byAddress = ofAddress(one, directory);
    const byName = token.includes(one.address) ? (one.code === null ? null : usable(one.code, directory)) : usable(token, directory);
    // With no code before the address, a reviewed coin named anywhere in the question is shown beside it, however the words point.
    const named = byName ? [byName] : one.code === null ? namedIn(question, directory).coins.filter((coin) => coin.issuer !== null || !byAddress) : [];
    const asks: Ask[] = byAddress ? [{ coin: byAddress, said: "MATCH" }] : [];
    for (const coin of named) if (coin.id !== byAddress?.id) asks.push({ coin, said: "OTHER" });
    if (!byAddress) asks.push(unknown);
    return { ok: true, asks };
  }
  const said: Said = holdsPartOfOne(question) ? "PARTIAL" : "NAMED";
  const coin = usable(token, directory);
  if (coin) return { ok: true, asks: [{ coin, said }] };
  // A whole phrase: the coins it names, and the warning too wherever it may name one that is not reviewed.
  const phrase = namedIn(token, directory);
  // Words that are only a cut address point at the coin the question names.
  const found = phrase.coins.length === 0 && phrase.cut && !phrase.others ? namedIn(question, directory) : phrase;
  if (found.coins.length === 0 && !phrase.others && !phrase.cut) return { ok: false, code: "OUT_OF_RANGE" };
  const asks: Ask[] = found.coins.map((coin) => ({ coin, said }));
  if (found.others || found.coins.length === 0) asks.push(unknown);
  return { ok: true, asks };
}

/* ---- the price ---- */

/** Past these a figure is not now: Reflector's limit, and the older feeds' own. */
const LEADER_SECS = 900;
const WITNESS_SECS = 90_000;
const SKEW_SECS = 60;

interface Price { readonly words: string; readonly at: Date | null; readonly shown: PriceRow | null; readonly figure: string | null }

function priceOf(newest: PriceRow | null, agreed: PriceRow | null, health: ReadonlyMap<string, Health>, now: Date): Price {
  const age = (at: Date) => (now.getTime() - at.getTime()) / 1000;
  const sane = (row: PriceRow | null) => (row && age(row.at) >= -SKEW_SECS ? row : null);
  const good = sane(agreed);
  const unknown = (words: string): Price => ({ words, at: good?.at ?? null, shown: null, figure: null });
  if (!newest) return unknown("Not known. Sync has no reading of it.");
  if (!sane(newest)) return unknown("Not known. Sync's last reading carries a time that cannot be right.");
  const lastAgreed = good ? ` Last agreed reading: ${timeWords(good.at)}.` : "";
  if (newest.state === "DISAGREE") return unknown(`Not known: the price feeds do not agree.${lastAgreed}`);
  if (newest.state !== "OK" || newest.value === null) return unknown(`Not known: the last reading could not be used.${lastAgreed}`);
  const stale = unknown(`Not known now. Last good reading: ${timeWords(newest.at)}.`);
  const value = priceWords(newest.value, newest.decimals);
  if (value === "0") return unknown("Not known: the last reading could not be used.");
  const known = (words: string): Price => ({ words, at: newest.at, shown: newest, figure: value });
  if (newest.ledBy === "reflector") {
    return age(newest.at) > LEADER_SECS ? stale
      : known(`${value} US dollars: Reflector's figure of ${timeWords(newest.at)}, with another price feed within 1%.`);
  }
  // The two older feeds may be hours old by their own time, so both must still be giving a sign of life.
  const alive = (name: string) => {
    const h = health.get(name);
    return h !== undefined && age(h.at) <= h.staleAfterSecs;
  };
  if (newest.ledBy !== "redstone" || age(newest.at) > WITNESS_SECS || !alive("redstone") || !alive("chainlink")) return stale;
  return known(age(newest.at) > LEADER_SECS
    ? `${value} US dollars as of ${timeWords(newest.at)}, older than usual: RedStone's figure, with Chainlink within 1%.`
    : `${value} US dollars: RedStone's figure of ${timeWords(newest.at)}, with Chainlink within 1%.`);
}

/* ---- swings, or the promise ---- */

/** Under this many priced days of the last 365, nothing is said of a year's swings. */
const YEAR_DAYS = 300;

const NO_SWINGS = "Worst fall in a year: not known.";
function swings(days: readonly DayRecord[], now: Date): { words: string; short: string } {
  const unknown = (words: string) => ({ words, short: NO_SWINGS });
  const { series, lastClosedDay } = dailySeries(days, now);
  const priced = series.days.filter((d) => d.state === "OK" && d.day > lastClosedDay - 365n).length;
  if (priced < YEAR_DAYS) return unknown(`Not known: Sync has prices for only ${priced} of the last 365 days.`);
  const found = lookBack({ series, amount: realMoney("USDC", 1_000_000_000n), cashBps: 0n, span: 365n, lastClosedDay });
  if (!found.ok) return unknown("Not known: the days Sync has are too far apart.");
  const last = found.latest?.day ?? found.to;
  const stopped = last < lastClosedDay - 1n ? `Daily prices are known only up to ${dateWords(dayDate(last))}. ` : "";
  const time = found.shorterThanAsked ? "in the time Sync has" : "in the last year";
  const fall = found.worst;
  if (!fall) return { words: `${stopped}No fall from a high ${time}.`, short: `No fall ${time}.` };
  const back = fall.back === null ? "It has not come back." : `It was back on ${dateWords(dayDate(fall.back))}.`;
  return {
    words: `${stopped}Worst fall ${time}: ${percentWords(fall.bps)} down, from ${dateWords(dayDate(fall.from))} to ${dateWords(dayDate(fall.to))}. ${back}`,
    short: `Worst fall ${time}: ${percentWords(fall.bps)} down.`,
  };
}

function promise(coin: KnownCoin, price: PriceRow | null): string {
  let now = "how far it is from that now is not known.";
  if (price?.value != null) {
    const one = 10n ** BigInt(price.decimals);
    const gap = price.value - one;
    // Under is rounded away from the dollar, over towards it.
    const bps = gap < 0n ? (-gap * 10_000n + one - 1n) / one : (gap * 10_000n) / one;
    now = gap === 0n ? "it is there now." : gap < 0n ? `now ${percentWords(bps)} under.` : bps === 0n ? "now less than 0.01% over." : `now ${percentWords(bps)} over.`;
  }
  return `Meant to stay at 1 US dollar; ${now}${coin.worstKnown ? ` ${coin.worstKnown.text}` : ""}`;
}

/* ---- who has power over it ---- */

/** A reading of the issuer's account older than this is said to be old. */
const FLAGS_SECS = 172_800;
const FLAGS = ["authRequired", "authRevocable", "authImmutable", "authClawbackEnabled", "canMintMore"] as const;
const flagsOf = (detail: CoinReading["detail"]): ReviewedIssuerFlags | null =>
  detail && FLAGS.every((name) => typeof detail[name] === "boolean") ? detail as unknown as ReviewedIssuerFlags : null;

const powerWords = (f: ReviewedIssuerFlags): string =>
  `Its issuer ${f.authRevocable ? "can freeze it in an account" : "cannot freeze it"}, ${f.authClawbackEnabled ? "can take it back" : "cannot take it back"}, `
  + `${f.canMintMore ? "can make more" : "cannot make more"}, and ${f.authImmutable ? "cannot change these powers" : "can change these powers"}.`
  + (f.authRequired ? " An account needs its approval to hold it." : "");

const reviewed = (coin: KnownCoin) => new Date(`${coin.reviewedOn}T00:00:00.000Z`);

/** The first of its powers in a few words. Freezing and taking back are the ones that can cost somebody their coins. */
const powerShort = (f: ReviewedIssuerFlags): string =>
  f.authRevocable && f.authClawbackEnabled ? "Its issuer can freeze it or take it back." : f.authRevocable ? "Its issuer can freeze it."
    : f.authClawbackEnabled ? "Its issuer can take it back." : "Its issuer cannot freeze it now.";

function powers(coin: KnownCoin, read: CoinReading | null, now: Date): { words: string; short: string; checkedOn: string } {
  if (coin.issuer === null) return { words: "It has no issuer, so nobody can freeze it in your account or take it back.", short: "Nobody can freeze it.", checkedOn: reviewed(coin).toISOString() };
  const flags = read && flagsOf(read.detail);
  if (read && flags) {
    const old = (now.getTime() - read.at.getTime()) / 1000 > FLAGS_SECS ? " Not read from the network since then." : "";
    return { words: `${powerWords(flags)}${old}`, short: powerShort(flags), checkedOn: read.at.toISOString() };
  }
  return { words: coin.flags ? `${powerWords(coin.flags)} From Sync's review, not read from the network.` : "Not known.", short: coin.flags ? powerShort(coin.flags) : "Who can freeze it: not known.", checkedOn: reviewed(coin).toISOString() };
}

function issuerLine(coin: KnownCoin, said: Said, mismatch: boolean): string {
  if (said === "PARTIAL") return "Not checked: part of your question looks like an address that is not whole.";
  if (coin.issuer === null) {
    return said === "OTHER" ? "No issuer: the network's own coin has none. The address you pasted is not it." : "No issuer: it is the network's own coin.";
  }
  const confirmed = coin.confirmedByOwner !== null;
  if (said === "OTHER") return `Not the same as the issuer Sync has on record.${confirmed ? "" : " That record is not confirmed yet."}`;
  if (mismatch) return "Not confirmed: the issuer's account and its website did not match at the last reading.";
  const paste = said === "NAMED" ? " A name proves nothing: paste the whole address to compare it." : "";
  if (!confirmed) return `Not confirmed yet: Sync's record of the issuer has not been checked by its owner.${paste}`;
  return said === "MATCH" ? "The same as the issuer Sync has on record."
    : `Another coin can use the name ${coin.code}: paste the whole address to compare it with the one under More.`;
}

/** The same in a word, for the front of the card. It follows `issuerLine` case by case. */
function issuerState(coin: KnownCoin, said: Said, mismatch: boolean): IssuerState {
  if (said === "PARTIAL") return "NOT_CHECKED";
  if (coin.issuer === null) return said === "OTHER" ? "NOT_SAME" : "NONE";
  if (said === "OTHER") return "NOT_SAME";
  if (mismatch) return "MISMATCH";
  if (coin.confirmedByOwner === null) return "NOT_CONFIRMED";
  return said === "MATCH" ? "SAME" : "PASTE";
}

/* ---- behind More ---- */

function rest(coin: KnownCoin, supply: CoinReading | null, now: Date): string[] {
  const confirmed = coin.confirmedByOwner ? "confirmed by the owner" : "not confirmed yet";
  const today = now.toISOString().slice(0, 10);
  return [
    coin.summary.text,
    coin.backing.text,
    ...coin.incidents.slice(0, 3).map((i) => i.text),
    ...(coin.issuer === null && supply?.state === "OK" && supply.value !== null
      ? [`${coin.code} in existence: ${supply.value / 10_000_000n}, read on ${dateWords(supply.at)}.`] : []),
    "Largest holders: not known.",
    ...(coin.issuer ? [`Issuer address on record: ${coin.issuer}, ${confirmed}.`, `Its contract on the real network: ${coin.contract}, ${confirmed}.`] : []),
    today > coin.reviewBy ? `Sync's review of this coin is overdue since ${dateWords(dayDate(dayNumber(coin.reviewBy)))}.`
      : `Reviewed by Sync on ${dateWords(reviewed(coin))}; next review by ${dateWords(dayDate(dayNumber(coin.reviewBy)))}.`,
  ];
}

const USES: Readonly<Record<string, string>> = {
  XLM: "Stellar's own coin, which pays the network's fees. Sync groups can hold a test copy. Test coins have no value.",
  USDC: "A coin meant to stand for one US dollar. Sync groups can hold a test copy. Test coins have no value.",
};

async function coinCard(records: MarketRecords, coin: KnownCoin, said: Said, now: Date): Promise<CardDraft> {
  const code = coin.code as "XLM" | "USDC";
  const [{ newest, agreed }, health, days, flags, toml, supply] = await Promise.all([
    records.price(coin.id), records.health(), coin.stablecoin ? [] : records.days(coin.id),
    coin.issuer ? records.reading(coin.id, "ISSUER_FLAGS") : null, coin.issuer ? records.reading(coin.id, "STELLAR_TOML") : null,
    coin.issuer ? null : records.reading(coin.id, "SUPPLY"),
  ]);
  const price = priceOf(newest, agreed, health, now);
  const mismatch = flags?.state === "UNVERIFIED" || toml?.state === "MISMATCH";
  const moved = coin.stablecoin ? null : swings(days, now);
  const { short: power, ...held } = powers(coin, flags, now);
  return {
    type: "COIN", net: "Real market", title: `About ${code}`,
    source: {
      words: newest ? "Price feeds on Stellar and Sync's records" : "Sync's reviewed record; no price reading held",
      at: (price.at ?? reviewed(coin)).toISOString(), oneSource: false,
    },
    body: {
      coin: code,
      name: `${coin.name} (${code})${said === "OTHER" ? ", not the address you pasted" : ""}`,
      use: USES[code]!,
      issuer: issuerLine(coin, said, mismatch),
      price: price.words,
      moves: moved?.words ?? promise(coin, price.shown),
      powers: held,
      short: {
        price: price.figure,
        about: coin.stablecoin ? "Promises one US dollar." : "Stellar's own coin. Its price moves freely.",
        low: moved?.short ?? coin.worstShort ?? "Its lowest price: not known.",
        power, issuer: issuerState(coin, said, mismatch),
      },
      more: rest(coin, supply, now),
    },
  };
}

function unknownCard(address: string | null, directory: readonly KnownCoin[]): CardDraft {
  return {
    type: "UNKNOWN_COIN", net: "Real market", title: "A coin Sync has no record of",
    source: {
      words: "Sync's reviewed list of coins", oneSource: false,
      at: new Date(Math.max(...directory.map((c) => Date.parse(`${c.reviewedOn}T00:00:00Z`)))).toISOString(),
    },
    body: { says: NO_RECORD, address },
  };
}

/** The cards for the words of the question the model pointed at. `now` is the newer of our clock and our records. */
export async function coinCards(records: MarketRecords, question: string, words: string, now: Date, directory: readonly KnownCoin[] = KNOWN_COINS):
  Promise<{ readonly ok: true; readonly drafts: readonly CardDraft[] } | { readonly ok: false; readonly code: ReasonCode }> {
  const which = whichCoins(question, words, directory);
  if (!which.ok) return which;
  const drafts: CardDraft[] = [];
  for (const ask of which.asks) {
    drafts.push(ask.coin ? await coinCard(records, ask.coin, ask.said, now) : unknownCard(ask.address, directory));
  }
  return { ok: true, drafts };
}
