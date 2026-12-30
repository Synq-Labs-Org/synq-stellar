/**
 * The pool card's figures, read back from the server's own finished sentences (`apps/api/src/assistant/pools.ts`), which
 * are all the card carries. Each sentence is matched whole: one that does not match exactly is shown as words and draws
 * nothing. Nothing here works out a new amount; `Number` only places shapes.
 */
import { grouped, parseDecimal, USDC_DECIMALS } from "../../../lib/amount.ts";
import type { CardOf } from "../../../lib/assistant.ts";

type Body = CardOf<"POOL">["body"];
export type PoolCoin = "USDC" | "XLM";

const AMOUNT = "[0-9]+(?:\\.[0-9]+)?";
const re = (source: string) => new RegExp(`^${source}$`);
const atomsOf = (text: string | undefined): bigint | null => (text === undefined ? null : parseDecimal(text, USDC_DECIMALS));
/** The same figure with thousands commas: nothing is rounded or dropped. */
export const readable = (atoms: bigint): string => grouped(atoms);

/* ---------- How much is in it ---------- */

export interface Reserve {
  readonly line: string;
  readonly coin: PoolCoin;
  readonly supplied: bigint | null;
  /** The server's own percentage, as written. */
  readonly lentOut: string | null;
  readonly free: bigint | null;
}

const RESERVE = re(`(USDC|XLM): (?:not known|(${AMOUNT}) \\1) supplied, (?:not known|(${AMOUNT})% lent out), (?:not known|(${AMOUNT}) \\1) free\\.`);

function reserveOf(line: string): Reserve | null {
  const m = RESERVE.exec(line);
  if (!m) return null;
  return { line, coin: m[1] as PoolCoin, supplied: atomsOf(m[2]), lentOut: m[3] ?? null, free: atomsOf(m[4]) };
}

export interface Pair { readonly usdc: bigint | null; readonly xlm: bigint | null }
const PAIR = re(`In the pool: (?:not known|(${AMOUNT}) USDC) and (?:not known|(${AMOUNT}) XLM)\\.`);

/* ---------- Cushion ---------- */

export interface Cushion { readonly value: string; readonly amber: boolean }
function cushionOf(line: string): Cushion | null {
  if (line === "Set aside for losses: could not be read.") return { value: "Not known", amber: false };
  if (line === "Set aside for losses: below the pool's own minimum, so none that counts.") {
    return { value: "Below the pool's minimum, so none that counts", amber: true };
  }
  const m = re(`Set aside for losses: above the pool's own minimum\\.(?: (${AMOUNT}%) of it is waiting to leave\\.)?`).exec(line);
  if (!m) return null;
  return { value: m[1] ? `Above the pool's minimum, ${m[1]} waiting to leave` : "Above the pool's minimum", amber: false };
}

/* ---------- Rate, fee, who can change it ---------- */

export interface Row { readonly label: string; readonly value: string; readonly amber?: boolean; readonly coin?: PoolCoin }

const RATE = re(`(USDC|XLM): (${AMOUNT}%) a year now, without reward coins \\(changes at any moment\\)\\.`);
export const RATE_NOTE = "Rates leave out reward coins and change at any moment.";
export const MOCK_FEED = "Prices here are set by hand by one key holder.";
export const MOCK_WORDS = "Mock price feed: set by hand by one key holder.";

const ADMINS: Readonly<Record<string, string>> = {
  "One account can change this pool. Sync can't see who holds it.": "One account. Sync can't see who holds it",
  "A contract can change this pool. Sync can't see who controls it.": "A contract. Sync can't see who controls it",
  "Another contract decides this pool's code. Sync can't see who controls it.": "Another contract. Sync can't see who controls it",
  "Sync can't see who can change this pool.": "Not known",
};
const FEEDS: Readonly<Record<string, string>> = {
  "Price feed: another contract. Sync can't see who controls it.": "Another contract. Sync can't see who controls it",
  "Price feed: not known.": "Not known",
};

export interface Read {
  readonly reserves: readonly Reserve[];
  readonly pair: Pair | null;
  readonly rows: readonly Row[];
  readonly rated: boolean;
  readonly mock: boolean;
  /** Every sentence that was not turned into a figure or a row, as the server wrote it. */
  readonly words: readonly string[];
}

export function readPool(body: Body): Read {
  const reserves: Reserve[] = [];
  let pair: Pair | null = null;
  const rates: { coin: PoolCoin; value: string }[] = [];
  const fees: Row[] = [];
  const cushions: Row[] = [];
  const who: Row[] = [];
  const words: string[] = [];
  let mock = false;

  for (const line of body.howMuch) {
    const reserve = reserveOf(line);
    const two = PAIR.exec(line);
    const cushion = cushionOf(line);
    if (reserve && !reserves.some((r) => r.coin === reserve.coin)) reserves.push(reserve);
    else if (two && !pair) pair = { usdc: atomsOf(two[1]), xlm: atomsOf(two[2]) };
    else if (cushion) cushions.push({ label: "Cushion", ...cushion });
    else words.push(line);
  }
  for (const line of body.costOrRate) {
    const rate = RATE.exec(line);
    const fee = re(`Swap fee: (${AMOUNT}%)\\.`).exec(line);
    if (rate) rates.push({ coin: rate[1] as PoolCoin, value: rate[2]! });
    else if (fee) fees.push({ label: "Swap fee", value: fee[1]! });
    else if (line === "Volume and fee income: not known.") fees.push({ label: "Volume and fee income", value: "Not known" });
    else words.push(line);
  }
  for (const line of body.whoCanChange) {
    if (line === MOCK_FEED) mock = true;
    else if (Object.hasOwn(ADMINS, line)) who.push({ label: "Admin", value: ADMINS[line]! });
    else if (Object.hasOwn(FEEDS, line)) who.push({ label: "Price feed", value: FEEDS[line]! });
    else words.push(line);
  }
  const rateRows: Row[] = rates.map((r) => ({ label: rates.length > 1 ? `${r.coin} rate a year` : "Rate a year", value: r.value, coin: r.coin }));
  return { reserves, pair, rows: [...rateRows, ...fees, ...cushions, ...who], rated: rates.length > 0, mock, words };
}

/* ---------- Can you take it out ---------- */

export interface Exit {
  /** The short answer. */
  readonly headline: string;
  readonly amber: boolean;
  /** The server's sentence, cut in three: the middle one is left to the picture where the picture shows it. */
  readonly before: string;
  readonly figure: string;
  readonly after: string;
  /** The coin the sentence is about. */
  readonly coin: PoolCoin | null;
}

const PREFIXES = [
  "This pool is on ice: Sync puts nothing new in. Taking out stays open. ",
  "This pool is frozen: it takes no new money. Taking out stays open. ",
];
const TOMORROW = "(?: It may not be there tomorrow if others take theirs first\\.)?";

export function exitOf(body: Body): Exit {
  const full = body.canGetOut;
  const whole = (headline: string, amber: boolean, coin: PoolCoin | null = null): Exit => ({ headline, amber, before: full, figure: "", after: "", coin });
  if (full === "This pool's code changed, so Sync cannot read or use it.") return whole("Sync cannot read it", true);

  const prefix = PREFIXES.find((p) => full.startsWith(p)) ?? "";
  const rest = full.slice(prefix.length);
  const stale = body.warnings.some((w) => w.startsWith("This reading is old") || w === "The time of this reading is not known.");
  const unsurePart = body.yourPart?.includes("could not be read") ?? false;
  const nothingOfOurs = body.yourPart === "The group has nothing in this pool.";

  let m: RegExpExecArray | null;
  if ((m = re(`The pool is full now: 0 (USDC|XLM) is free to take out\\.(?: The group could not take its ${AMOUNT} \\1 back now\\.)?`).exec(rest))) {
    return whole("Not right now", true, m[1] as PoolCoin);
  }
  if ((m = re("The pool holds no (USDC|XLM) now: 0 \\1 is free to take out\\.").exec(rest))) {
    return whole("Nothing in it now", false, m[1] as PoolCoin);
  }
  if ((m = re(`Only ${AMOUNT} (USDC|XLM) is free now, less than the group's ${AMOUNT} \\1\\. The group could not take all of its \\1 back now\\.`).exec(rest))) {
    return whole("Not all of it now", true, m[1] as PoolCoin);
  }
  if ((m = re(`Over 95% of the (USDC|XLM) is lent out: ${AMOUNT} \\1 is free now, so getting out is in doubt\\.(?: That covers the group's ${AMOUNT} \\1 for now\\.)?`).exec(rest))) {
    return whole("In doubt", true, m[1] as PoolCoin);
  }
  const yes = stale ? "Yes, at that reading" : "Yes, right now";
  if ((m = re(`${AMOUNT} (USDC|XLM) is free now\\. That covers the group's ${AMOUNT} \\1 now\\.(?: It may not tomorrow if others take theirs first\\.)?`).exec(rest))) {
    return whole(unsurePart ? "Your part is not known" : yes, false, m[1] as PoolCoin);
  }
  if ((m = re(`(${AMOUNT} (USDC|XLM) is free to take out now\\.)(${TOMORROW})`).exec(rest))) {
    // "Yes" is about somebody's money: without knowing the group's part, or with none of it here, only the cash is said.
    // "Yes" beside less than one coin would promise more than is there.
    if (!unsurePart && /^0[ .]/.test(m[1]!)) {
      return { headline: stale ? "Almost nothing was free" : "Almost nothing is free", amber: true, before: prefix, figure: m[1]!, after: m[3]!.trim(), coin: m[2] as PoolCoin };
    }
    const headline = unsurePart ? "Your part is not known" : nothingOfOurs ? (stale ? "Cash was free" : "Cash is free now") : yes;
    return { headline, amber: false, before: prefix, figure: m[1]!, after: m[3]!.trim(), coin: m[2] as PoolCoin };
  }
  const coin = /\b(USDC|XLM)\b/.exec(rest)?.[1] as PoolCoin | undefined;
  return whole("Not known", false, coin ?? null);
}

/* ---------- Sizes ---------- */

/** The circle that stands for everything supplied, in the stage's own units. */
export const WHOLE_R = 66;
/** Below this radius a shape is not drawn at all: drawing it larger would say there is more than there is. */
export const SMALLEST_R = 14;
const PARTS = 1_000_000n;

/**
 * One rule for every card: a circle's area is its share of what was supplied to that coin's pool.
 * Null: no circle (not known, nothing, more than the whole, or too small to draw to scale).
 */
export function radiusOfShare(share: number | null): number | null {
  if (share === null || !(share > 0) || share > 1) return null;
  const r = WHOLE_R * Math.sqrt(share);
  return r >= SMALLEST_R ? r : null;
}
export const freeShare = (r: Reserve): number | null =>
  r.free === null || r.supplied === null || r.supplied === 0n || r.free > r.supplied ? null : Number((r.free * PARTS) / r.supplied) / Number(PARTS);
export const lentShare = (r: Reserve): number | null =>
  r.lentOut === null || r.supplied === null || r.supplied === 0n ? null : Number(r.lentOut) / 100;
