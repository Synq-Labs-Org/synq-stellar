/**
 * The published fear and greed figure, as the collector wrote it down. It is shown with its day and who publishes it,
 * or said to be not known. It feeds nothing: no option, no rule, no sum reads it.
 */
import type { CardDraft } from "@sync-stellar/assistant/check";
import { MOOD_LIMITS } from "@sync-stellar/assistant/shapes";
import { DAY_MS, dayNumber } from "./market-words.ts";

/** Our own words for the ranges their history uses: the source's words are never stored or passed on. */
const RANGES = [[25, "extreme fear"], [46, "fear"], [54, "neutral"], [75, "greed"], [100, "extreme greed"]] as const;

export function moodCard(row: { readonly day: string; readonly value: number } | null, now: Date): CardDraft {
  // One figure a day: today's or yesterday's. A day ahead is our clock just past midnight and theirs not.
  const age = row === null ? null : Math.floor(now.getTime() / DAY_MS) - dayNumber(row.day);
  const held = row !== null && age !== null && age >= -1;
  const current = held && age! <= 1;
  const word = current ? RANGES.find(([top]) => row.value <= top)![1] : null;
  return {
    type: "MOOD", net: "Real market", title: "The market's mood",
    source: {
      words: current ? "Alternative.me, the crypto fear and greed figure" : held ? "Alternative.me: Sync holds no newer figure than this day's" : "Alternative.me: Sync holds no figure",
      at: held ? `${row.day}T00:00:00.000Z` : now.toISOString(), oneSource: true,
    },
    body: { figure: current ? `${row.value} of 100, "${word}"` : "not known", limits: MOOD_LIMITS },
  };
}
