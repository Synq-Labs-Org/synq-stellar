/**
 * Market source pages. A malformed or future-dated daily record must not throw away a whole
 * Horizon page, and a far-future record must never be returned as a finished day.
 */
import { describe, expect, it } from "vitest";
import { fetchHorizonDailyCloses, parseDailyCloseRecord } from "../../../packages/market-reader/src/horizon.ts";

const LEDGER_TIME = 1_798_232_900n; // 2026-12-25 UTC
const YESTERDAY = {
  timestamp: "1798070400000", // 2026-12-24 UTC
  trade_count: "43842",
  base_volume: "9590771.3730207",
  counter_volume: "1136861.6887762",
  avg: "0.1185370",
  close_r: { n: "10000000", d: "83450176" },
};

const lookupFn = async () => [{ address: "140.82.121.4", family: 4 }];

describe("Horizon daily closes at their edges", () => {
  it("skips a timestamp too large for a date instead of throwing out of the parser", () => {
    const huge = { ...YESTERDAY, timestamp: "99999999999999999999" };
    expect(() => parseDailyCloseRecord("stellar:native", huge, LEDGER_TIME)).not.toThrow();
    expect(parseDailyCloseRecord("stellar:native", huge, LEDGER_TIME)).toBeNull();
  });

  it("ignores a far-future day whose ISO year starts with a plus sign", () => {
    const farFuture = { ...YESTERDAY, timestamp: "253402300800000" }; // +010000-01-01T00:00:00.000Z
    expect(parseDailyCloseRecord("stellar:native", farFuture, LEDGER_TIME)).toBeNull();
  });

  it("keeps the good records on a page that also holds a timestamp too large for a date", async () => {
    const records = [{ ...YESTERDAY, timestamp: "99999999999999999999" }, YESTERDAY];
    const fetchFn = (async () => new Response(JSON.stringify({ _embedded: { records } }), { status: 200 })) as typeof fetch;
    const rows = await fetchHorizonDailyCloses({ ledgerTimeSecs: LEDGER_TIME, limit: 7, fetchFn, lookupFn });
    expect(rows.map((r) => r.day)).toEqual(["2026-12-24"]);
  });
});
