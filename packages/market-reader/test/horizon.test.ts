import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchAllHorizonXlmCloses, fetchHorizonLedgerTime, fetchIssuerFlags, parseDailyCloseRecord, parseLumensSupply,
} from "../src/horizon.ts";
import { parseMoodResponse } from "../src/mood.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as unknown;
const recorded = (fixture("horizon-xlm-usdc-days.json") as { _embedded: { records: Record<string, unknown>[] } })._embedded.records;
const DAY = 86_400_000;
const NOW = 1_798_233_771n; // 2026-12-25, the day of the newest recorded candle, which is still open
const lookupFn = async () => [{ address: "140.82.121.4", family: 4 }];

/** Horizon as it answers: newest first, `end_time` not included, at most `limit` records. */
function horizon(days: number, newestMs = 1_798_156_800_000) {
  const all = Array.from({ length: days }, (_, i) => ({ ...recorded[1]!, timestamp: String(newestMs - i * DAY) }));
  const asked: string[] = [];
  const fetchFn = async (input: string | URL | Request) => {
    const url = new URL(String(input));
    asked.push(url.search);
    const end = Number(url.searchParams.get("end_time") ?? Number.MAX_SAFE_INTEGER);
    const records = all.filter((r) => Number(r.timestamp) < end).slice(0, Number(url.searchParams.get("limit")));
    return new Response(JSON.stringify({ _embedded: { records } }), { status: 200 });
  };
  return { fetchFn: fetchFn as typeof fetch, asked };
}

afterEach(() => { vi.useRealTimers(); });

describe("the first fill of daily closes", () => {
  it("takes every finished day Horizon still has, across pages, with none lost at a page edge", async () => {
    const source = horizon(405);
    const rows = await fetchAllHorizonXlmCloses({ ledgerTimeSecs: NOW, fetchFn: source.fetchFn, lookupFn });
    expect(rows).toHaveLength(404); // the 405th is today's, unfinished
    expect(rows.at(-1)!.day).toBe("2026-12-24");
    for (let i = 1; i < rows.length; i++) {
      expect(Date.parse(rows[i]!.day) - Date.parse(rows[i - 1]!.day), rows[i]!.day).toBe(DAY);
    }
  });

  it("waits longer for a page of 200 days than for a small answer: a real one took 6.7 s", async () => {
    vi.useFakeTimers();
    const source = horizon(2);
    const slow = (async (input, init) => {
      await new Promise<void>((done, fail) => {
        const timer = setTimeout(done, 7_000);
        init?.signal?.addEventListener("abort", () => { clearTimeout(timer); fail(new Error("aborted")); });
      });
      return source.fetchFn(input, init);
    }) as typeof fetch;
    const result = fetchAllHorizonXlmCloses({ ledgerTimeSecs: NOW, fetchFn: slow, lookupFn })
      .then((rows) => rows.length, (e: unknown) => String(e));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toBe(1);
  });
});

describe("one recorded daily candle", () => {
  it("stores the volume-weighted price and the close, and says one source had the day", () => {
    const row = parseDailyCloseRecord("stellar:native", recorded[1], NOW)!;
    expect(row).toMatchObject({ day: "2026-12-24", dayPrice: 1_185_370n, close: 1_198_319n, sourceCount: 1, state: "OK" });
  });

  it("says two sources had the day once a feed reading was there to check the close", () => {
    const agreeing = parseDailyCloseRecord("stellar:native", recorded[1], NOW, 119_900_000_000_000_000n)!;
    expect(agreeing).toMatchObject({ sourceCount: 2, state: "OK" });
    const far = parseDailyCloseRecord("stellar:native", recorded[1], NOW, 100_000_000_000_000_000n)!;
    expect(far).toMatchObject({ sourceCount: 2, state: "DISPUTED", reason: "CLOSE_FAR_FROM_FEED" });
  });

  it("5_QUANT case 17 & 18: a close eight times the day's price is disputed", () => {
    const row = parseDailyCloseRecord("stellar:native", { ...recorded[1], close_r: { n: "948296", d: "1000000" } }, NOW)!;
    expect(row).toMatchObject({ state: "DISPUTED", reason: "CLOSE_FAR_FROM_DAY_PRICE", dayPrice: 1_185_370n });
  });

  it("is missing, never usable, when there is no volume-weighted price to look back with", () => {
    const row = parseDailyCloseRecord("stellar:native", { ...recorded[1], avg: "0.0000000" }, NOW)!;
    expect(row).toMatchObject({ state: "MISSING", reason: "NO_DAY_PRICE", close: null, dayPrice: null, sourceCount: 0 });
  });
});

describe("the other public pages", () => {
  it("takes the newest ledger's close time from Horizon", async () => {
    const fetchFn = (async () => new Response(JSON.stringify({ _embedded: { records: [{ closed_at: "2026-12-25T21:23:11Z" }] } }))) as typeof fetch;
    await expect(fetchHorizonLedgerTime({ fetchFn, lookupFn })).resolves.toBe(1_798_233_791n);
  });

  it("refuses an account answer about another issuer", async () => {
    const asked = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const other = {
      id: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
      flags: { auth_required: false, auth_revocable: false, auth_immutable: false, auth_clawback_enabled: false }, signers: [],
    };
    const fetchFn = (async () => new Response(JSON.stringify(other))) as typeof fetch;
    await expect(fetchIssuerFlags(asked, { fetchFn, lookupFn })).rejects.toThrow("OTHER_ACCOUNT");
  });

  it("case 30: takes the XLM supply only while it is the total less what was burned", () => {
    const page = fixture("lumens.json") as Record<string, string>;
    expect(parseLumensSupply(page).totalSupplyAtoms).toBe(500_017_866_991_970_694n);
    expect(() => parseLumensSupply({ ...page, totalSupply: "105443902087.3472865" })).toThrow("INCONSISTENT_LUMENS_SUPPLY");
  });

  it("keeps only day and number from a recorded mood answer", () => {
    expect(parseMoodResponse(fixture("alternative-me.json")).map((r) => [r.day, r.value]))
      .toEqual([["2026-12-23", 10], ["2026-12-24", 13], ["2026-12-25", 15]]);
  });
});
