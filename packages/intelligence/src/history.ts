/**
 * What happened before, in whole numbers: what an amount would have become with a share kept in cash and the rest in
 * one coin, and the worst stretch on the way. A day without an agreed price is never filled in. Money is rounded down;
 * a loss is rounded away from zero and a gain towards it. Also the two kinds of money, which never meet in one sum.
 */
import { Refusal } from "@sync-stellar/domain";

/** TEST is the group's own test money. MAIN is the real market. */
export type Net = "TEST" | "MAIN";
export interface Money<N extends Net> { readonly net: N; readonly coin: "USDC" | "XLM"; readonly atoms: bigint }

function money<N extends Net>(net: N, coin: "USDC" | "XLM", atoms: bigint): Money<N> {
  if (typeof atoms !== "bigint" || atoms < 0n) throw new Refusal("MONEY_INVALID");
  return { net, coin, atoms };
}
export const testMoney = (coin: "USDC" | "XLM", atoms: bigint): Money<"TEST"> => money("TEST", coin, atoms);
export const realMoney = (coin: "USDC" | "XLM", atoms: bigint): Money<"MAIN"> => money("MAIN", coin, atoms);

/** A sum of test money and the real market does not compile, and is refused should the types be talked round. */
export function addMoney<N extends Net>(a: Money<N>, b: Money<NoInfer<N>>): Money<N> {
  if (a.net !== b.net) throw new Refusal("MONEY_NETS_DIFFER");
  if (a.coin !== b.coin) throw new Refusal("MONEY_COINS_DIFFER");
  return money(a.net, a.coin, a.atoms + b.atoms);
}

export interface PriceDay {
  /** Days since 1 January 1970, UTC, by the ledger's close. */
  readonly day: bigint;
  /** The day's volume-weighted price: USDC atoms for one coin. Never its high or low. */
  readonly price: bigint;
  /** Only OK days are used. */
  readonly state: "OK" | "DISPUTED" | "MISSING";
  readonly sources: 1n | 2n;
}
export interface PriceSeries { readonly net: "MAIN"; readonly coin: "XLM"; readonly days: readonly PriceDay[] }
export interface LookInput {
  readonly series: PriceSeries;
  /** An amount the asker typed, in USDC. A group's balance is test money and does not fit. */
  readonly amount: Money<"MAIN">;
  /** The share kept in cash, in hundredths of a percent; the rest is in the coin and never rebalanced. */
  readonly cashBps: bigint;
  /** The last days asked for, or null for everything. */
  readonly span: bigint | null;
  /** The last day that has closed. */
  readonly lastClosedDay: bigint;
}

export const MIN_LOOK_DAYS = 90n;
/** More days than this in a row without a price and the time is split there. */
const MOST_HOLE = 2n;
const MOST_ATOMS = 10n ** 30n;
const BPS = 10_000n;

export interface Fall {
  /** Below zero. */
  readonly bps: bigint;
  /** The day of the high it fell from, and of its low. */
  readonly from: bigint;
  readonly to: bigint;
  /** The first day back at that high, or null when it has not come back. */
  readonly back: bigint | null;
  /** From the high to the day it was back, or to the last day known. */
  readonly days: bigint;
  /** It lies wholly or partly outside the days the end value is taken from. */
  readonly beyondUsed: boolean;
}
export interface Outcome { readonly end: Money<"MAIN">; readonly changeBps: bigint; readonly worst: Fall | null }
export interface PathDay {
  readonly day: bigint;
  /** What the amount was worth, in hundredths of a percent of what was put in, cut. */
  readonly bps: bigint;
  readonly sources: 1n | 2n;
}
export interface LookOk extends Outcome {
  readonly ok: true;
  /** Every day the end value is taken from, for a picture of it. */
  readonly path: readonly PathDay[];
  /** The first and last day the end value is taken from. */
  readonly from: bigint;
  readonly to: bigint;
  readonly known: bigint;
  readonly missing: bigint;
  readonly disputed: bigint;
  /** Days that rest on one source only. */
  readonly oneSource: bigint;
  /** A long hole split the time; the longer piece was used. */
  readonly split: boolean;
  readonly shorterThanAsked: boolean;
  /** The last day known and the change to it, when the piece used ends before it. */
  readonly latest: { readonly day: bigint; readonly changeBps: bigint } | null;
  /** The amount left as it is. */
  readonly doNothing: Money<"MAIN">;
  /** The same with nothing kept in cash. */
  readonly allCoin: Outcome;
}
export type LookRefusal = "NOT_REAL_MARKET" | "BAD_INPUT" | "BAD_DAYS" | "BAD_PRICE";
export type LookResult =
  | LookOk
  | { readonly ok: false; readonly reason: LookRefusal }
  | { readonly ok: false; readonly reason: "TOO_FEW_DAYS"; readonly known: bigint; readonly needed: bigint };

/** `diff` against `from`, in hundredths of a percent: a gain cut, a loss rounded up. */
const changeBps = (diff: bigint, from: bigint): bigint => (diff >= 0n ? (diff * BPS) / from : -((-diff * BPS + from - 1n) / from));

type Days = readonly [PriceDay, ...PriceDay[]];

function checked(input: LookInput): LookRefusal | null {
  const { series, amount, cashBps, span, lastClosedDay } = input;
  if (series.net !== "MAIN" || amount.net !== "MAIN") return "NOT_REAL_MARKET";
  if (series.coin !== "XLM" || amount.coin !== "USDC" || amount.atoms <= 0n || amount.atoms > MOST_ATOMS) return "BAD_INPUT";
  if (cashBps < 0n || cashBps > BPS || (span !== null && span <= 0n)) return "BAD_INPUT";
  let before: bigint | null = null;
  for (const d of series.days) {
    if ((before !== null && d.day <= before) || d.day > lastClosedDay || !["OK", "DISPUTED", "MISSING"].includes(d.state)) return "BAD_DAYS";
    if (d.state === "OK" && d.price <= 0n) return "BAD_PRICE";
    before = d.day;
  }
  return null;
}

/** The longer pieces are taken apart where the hole is too long; of two equal ones the newer is used. */
function piecesOf(known: Days): Days[] {
  const pieces: [PriceDay, ...PriceDay[]][] = [[known[0]]];
  for (const d of known.slice(1)) {
    const piece = pieces.at(-1)!;
    if (d.day - piece.at(-1)!.day - 1n > MOST_HOLE) pieces.push([d]);
    else piece.push(d);
  }
  return pieces;
}

/**
 * The amount held from the first day of `days`. Each day's value is `over(d) / days[0].price`: one denominator, so
 * every comparison and share is exact, and only the money itself is rounded down.
 */
function held(days: Days, amount: bigint, cashBps: bigint) {
  const put = (amount * (BPS - cashBps)) / BPS;
  const start = days[0].price;
  const over = (d: PriceDay) => (amount - put) * start + put * d.price;
  let high = days[0];
  let worst: { fall: bigint; top: bigint; from: PriceDay; to: PriceDay } | null = null;
  for (const d of days) {
    if (over(d) > over(high)) high = d;
    const fall = over(d) - over(high);
    if (fall < 0n && (worst === null || fall * worst.top < worst.fall * over(high))) worst = { fall, top: over(high), from: high, to: d };
  }
  const last = days.at(-1)!;
  let found: Omit<Fall, "beyondUsed"> | null = null;
  if (worst !== null) {
    const { from, to, top } = worst;
    const back = days.find((d) => d.day > to.day && over(d) >= top) ?? null;
    found = { bps: changeBps(worst.fall, top), from: from.day, to: to.day, back: back?.day ?? null, days: (back ?? last).day - from.day };
  }
  return {
    worst: found,
    exact: worst === null ? null : { fall: worst.fall, top: worst.top },
    end: over(last) / start,
    changeBps: changeBps(over(last) - amount * start, amount * start),
    path: days.map((d): PathDay => ({ day: d.day, bps: (over(d) * BPS) / (amount * start), sources: d.sources })),
  };
}

export function lookBack(input: LookInput): LookResult {
  const refused = checked(input);
  if (refused !== null) return { ok: false, reason: refused };
  const { series, amount, cashBps, span, lastClosedDay } = input;
  const since = span === null ? null : lastClosedDay - span + 1n;
  const asked = since === null ? series.days : series.days.filter((d) => d.day >= since);
  const known = asked.filter((d) => d.state === "OK") as PriceDay[] as [PriceDay, ...PriceDay[]];
  const pieces = known.length === 0 ? [] : piecesOf(known);
  const used = pieces.reduce<Days | null>((best, piece) => (best === null || piece.length >= best.length ? piece : best), null);
  if (used === null || BigInt(used.length) < MIN_LOOK_DAYS) {
    return { ok: false, reason: "TOO_FEW_DAYS", known: BigInt(used?.length ?? 0), needed: MIN_LOOK_DAYS };
  }
  const from = used[0].day;
  const to = used.at(-1)!.day;
  const newest = known.at(-1)!;

  /** The worst stretch of the piece used, or a worse one anywhere in what is known: a hole never hides a fall. */
  const outcome = (share: bigint): Outcome & { latestBps: bigint; path: readonly PathDay[] } => {
    const piece = held(used, amount.atoms, share);
    const all = held(known, amount.atoms, share);
    const worse = all.exact !== null && (piece.exact === null || all.exact.fall * piece.exact.top < piece.exact.fall * all.exact.top);
    const worst = worse ? all.worst : piece.worst;
    return {
      end: realMoney("USDC", piece.end),
      changeBps: piece.changeBps,
      worst: worst === null ? null : { ...worst, beyondUsed: worst.from < from || worst.to > to },
      latestBps: all.changeBps,
      path: piece.path,
    };
  };

  const firstHeld = series.days[0]!.day;
  const start = since === null || firstHeld > since ? firstHeld : since;
  const disputed = BigInt(asked.filter((d) => d.state === "DISPUTED").length);
  const { latestBps, ...mixed } = outcome(cashBps);
  const alone = outcome(0n);
  const allCoin: Outcome = { end: alone.end, changeBps: alone.changeBps, worst: alone.worst };
  return {
    ok: true,
    ...mixed,
    from,
    to,
    known: BigInt(used.length),
    missing: lastClosedDay - start + 1n - BigInt(known.length) - disputed,
    disputed,
    oneSource: BigInt(used.filter((d) => d.sources === 1n).length),
    split: pieces.length > 1,
    shorterThanAsked: since !== null && series.days.find((d) => d.state === "OK")!.day > since,
    latest: newest.day === to ? null : { day: newest.day, changeBps: latestBps },
    doNothing: amount,
    allCoin,
  };
}
