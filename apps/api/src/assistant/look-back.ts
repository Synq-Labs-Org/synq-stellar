/**
 * What happened before, as a card: an amount with a share kept in cash and the rest in XLM, over daily prices from our
 * records, worst stretch first. The amount is the asker's own words or 100 as an example; a group's balance is test
 * money and is never read here. Days without an agreed price are left out and counted, never filled in.
 */
import type { CardDraft } from "@sync-stellar/assistant/check";
import { MOST_POINTS, type Card, type CardRead, type ReasonCode } from "@sync-stellar/assistant/shapes";
import { lookBack, realMoney, type Fall, type LookOk, type PriceSeries } from "@sync-stellar/intelligence";
import type { DayRecord } from "./market-records.ts";
import { dateWords, DAY_MS, dayDate, dayNumber, moneyWords, percentWords, typedWords } from "./market-words.ts";

export type LookAsk = Omit<Extract<CardRead, { name: "look_back" }>, "name">;

const EXAMPLE_ATOMS = 1_000_000_000n;
const MOST_ATOMS = 10n ** 30n;

/** The kept days as the figures take them: the day's volume-weighted price at seven places, and only closed days. */
export function dailySeries(days: readonly DayRecord[], now: Date): { readonly series: PriceSeries; readonly lastClosedDay: bigint } {
  const lastClosedDay = BigInt(Math.floor(now.getTime() / DAY_MS) - 1);
  const series: PriceSeries = {
    net: "MAIN", coin: "XLM",
    days: days.map((d) => {
      // A day kept at another scale is no price here, rather than a wrong one.
      const usable = d.state === "OK" && d.decimals === 7 && d.price !== null && d.price > 0n;
      return {
        day: BigInt(dayNumber(d.day)), price: usable ? d.price! : 0n,
        state: usable ? "OK" as const : d.state === "DISPUTED" ? "DISPUTED" as const : "MISSING" as const,
        sources: d.sources >= 2 ? 2n as const : 1n as const,
      };
    }).filter((d) => d.day <= lastClosedDay),
  };
  return { series, lastClosedDay };
}

const day = (n: bigint): string => dateWords(dayDate(n));
const change = (bps: bigint): string => (bps === 0n ? "no change" : `${bps < 0n ? "down" : "up"} ${percentWords(bps)}`);
const count = (n: bigint): string => `${n} ${n === 1n ? "day" : "days"}`;

function worstLine(fall: Fall | null): string {
  if (!fall) return "Never below an earlier high on the way.";
  const back = fall.back === null ? "Not back since." : `Back on ${day(fall.back)}, ${count(fall.days)} after that high.`;
  return `Worst on the way: ${percentWords(fall.bps)} down from its high on ${day(fall.from)}, reached on ${day(fall.to)}. ${back}${fall.beyondUsed ? " Part of it lies outside the days used." : ""}`;
}

/** A value past this would leave the line no room for anything else. */
const MOST_BPS = 1_000_000_000n;
type Graph = Extract<Card, { type: "LOOK_BACK" }>["body"]["graph"];

/**
 * The days as points. Where there are too many, each stretch keeps its lowest and its highest day, so that no fall or
 * rise is smoothed away; the first and last day and both ends of the worst fall are always there.
 */
export function graphOf(found: LookOk, start: bigint): Graph {
  const { path, worst } = found;
  if (worst?.beyondUsed || path.length < 2 || path.some((d) => d.bps > MOST_BPS)) return null;
  const at = (day: bigint) => path.findIndex((d) => d.day === day);
  const high = worst ? at(worst.from) : -1;
  const low = worst ? at(worst.to) : -1;
  const kept = new Set([0, path.length - 1, ...(worst ? [high, low] : [])]);
  if (path.length <= MOST_POINTS) path.forEach((_d, i) => kept.add(i));
  else {
    const stretches = (MOST_POINTS - 4) / 2;
    for (let s = 0; s < stretches; s++) {
      const first = Math.floor((s * path.length) / stretches);
      const end = Math.floor(((s + 1) * path.length) / stretches);
      let [least, most] = [first, first];
      for (let i = first; i < end; i++) {
        if (path[i]!.bps < path[least]!.bps) least = i;
        if (path[i]!.bps > path[most]!.bps) most = i;
      }
      kept.add(least).add(most);
    }
  }
  const order = [...kept].sort((a, b) => a - b);
  return {
    from: dayDate(path[0]!.day).toISOString().slice(0, 10),
    points: order.map((i) => [Number(path[i]!.day - path[0]!.day), Number(path[i]!.bps), path[i]!.sources === 1n ? 1 : 2]),
    fall: worst ? { bps: Number(worst.bps), high: order.indexOf(high), low: order.indexOf(low) } : null,
    start: String(start), end: String(found.end.atoms),
    allCoin: null,
  };
}

export function lookBackCard(records: readonly DayRecord[], ask: LookAsk, now: Date):
  { readonly ok: true; readonly draft: CardDraft } | { readonly ok: false; readonly code: ReasonCode } {
  // Sync keeps daily prices of XLM only.
  if (ask.coin !== "XLM") return { ok: false, code: "NOT_OFFERED" };
  const amount = ask.amount === null ? EXAMPLE_ATOMS : BigInt(ask.amount.atoms);
  if ((ask.amount && ask.amount.coin === "XLM") || amount <= 0n || amount > MOST_ATOMS) return { ok: false, code: "OUT_OF_RANGE" };
  if (ask.what === "KEEP_CASH" && ask.share === null) return { ok: false, code: "NOT_YOUR_WORDS" };
  const cash = BigInt(ask.share?.bps ?? 0);
  const { series, lastClosedDay } = dailySeries(records, now);
  const found = lookBack({ series, amount: realMoney("USDC", amount), cashBps: cash, span: ask.span.days === null ? null : BigInt(ask.span.days), lastClosedDay });
  if (!found.ok && found.reason !== "TOO_FEW_DAYS") return { ok: false, code: "READ_UNAVAILABLE" };

  const lead = ask.amount === null ? `${typedWords(amount)} USDC as an example, not your group's money: ` : `${typedWords(amount)} USDC, `;
  const mix = cash === 0n ? "all of it in XLM" : cash === 10_000n ? "all of it kept as cash" : `${percentWords(cash)} kept as cash, the rest in XLM`;
  const over = ask.span.days === null ? "over all the days Sync has" : `over the last ${ask.span.days} days`;
  const newest = found.ok ? found.latest?.day ?? found.to : series.days.findLast((d) => d.state === "OK")?.day;
  const card = (body: { worst: string; result: string; beside: string[]; data: string; leftOut: string; graph: Graph }, oneSource: boolean): CardDraft => ({
    type: "LOOK_BACK", net: "Real market", title: ask.what === "KEEP_CASH" ? "If some had been kept in cash" : "How bad it got",
    source: {
      words: newest === undefined ? "Sync holds no daily price" : "Stellar's own exchange, in Sync's daily record",
      at: (newest === undefined ? now : dayDate(newest)).toISOString(), oneSource,
    },
    body: {
      what: ask.what, coin: "XLM", asked: `${lead}${mix}, ${over}.`, banner: "What happened, not what will happen.",
      costs: "No cost of buying or selling is counted, and nothing is added for lending.", ...body,
    },
  });

  if (!found.ok) {
    return {
      ok: true,
      draft: card({
        worst: "The worst stretch is not known.",
        result: `Not known: Sync has ${found.known} days of prices for that time and needs ${found.needed}.`,
        beside: [], data: "Daily prices from Stellar's own exchange.", leftOut: "Nothing was worked out.", graph: null,
      }, false),
    };
  }

  const all = found.allCoin;
  const drawn = graphOf(found, amount);
  const beside = [`Do nothing: ${typedWords(amount)} USDC stays ${typedWords(amount)} USDC.`];
  if (cash > 0n) {
    beside.push(`All in XLM: ${moneyWords(all.end.atoms)} USDC (${change(all.changeBps)}), ${all.worst ? `worst fall ${percentWords(all.worst.bps)}` : "never below an earlier high"}.`);
  }
  if (found.latest) beside.push(`A later stretch is not in the result: by ${day(found.latest.day)} the change was ${change(found.latest.changeBps)}.`);

  const corrected = BigInt(records.filter((d) => d.corrected && BigInt(dayNumber(d.day)) >= found.from && BigInt(dayNumber(d.day)) <= found.to).length);
  const gone = [
    ...(found.missing > 0n ? [`${count(found.missing)} with no price`] : []),
    ...(found.disputed > 0n ? [found.missing > 0n ? `${found.disputed} disputed` : `${count(found.disputed)} disputed`] : []),
  ];
  const leftOut = [
    `Left out: ${gone.join(", ") || "no day"}.`,
    ...(found.oneSource > 0n ? [`${count(found.oneSource)} used ${found.oneSource === 1n ? "rests" : "rest"} on one source only.`] : []),
    ...(corrected > 0n ? [`${count(corrected)} used ${corrected === 1n ? "was" : "were"} corrected after ${corrected === 1n ? "it was" : "they were"} first read.`] : []),
    ...(found.split ? ["A long gap splits the time; the longer part is used."] : []),
  ].join(" ");
  const data = [
    `Daily prices from Stellar's own exchange: ${found.known} days, ${day(found.from)} to ${day(found.to)}.`,
    ...(newest! < lastClosedDay - 1n ? [`Prices are known only up to ${day(newest!)}.`] : []),
    ...(found.shorterThanAsked ? ["Sync has less than the time asked."] : []),
  ].join(" ");

  return {
    ok: true,
    draft: card({
      worst: worstLine(found.worst),
      result: `On ${day(found.to)} it would have been worth ${moneyWords(found.end.atoms)} USDC, ${change(found.changeBps)} from ${day(found.from)}.`,
      beside, data, leftOut,
      graph: drawn && { ...drawn, allCoin: cash > 0n ? { end: String(all.end.atoms), fallBps: all.worst ? Number(all.worst.bps) : null } : null },
    }, found.oneSource > 0n),
  };
}
