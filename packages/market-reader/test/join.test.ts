import { describe, expect, it } from "vitest";
import {
  checkSingleMarketDepth, joinPriceFeeds, scaleTo18, withinBps, type FeedReading,
} from "../src/join.ts";

const LEDGER_TIME = 1_798_232_900n;
const feed = (source: FeedReading["source"], atoms: bigint, decimals: number, ageSecs: bigint): FeedReading => ({
  source, atoms, decimals, feedTime: LEDGER_TIME - ageSecs, ledgerTime: LEDGER_TIME, ledger: 66_188_285, rawHash: "a".repeat(64),
});

describe("joinPriceFeeds (4_COINS section 2B & cases 16-20, 25, 32, 50)", () => {
  it("case 16: Reflector 10 min late is accepted and returns Reflector's own figure (never an average)", () => {
    const ref = feed("REFLECTOR", 117_768_283_527_42n, 14, 600n);
    const rs = feed("REDSTONE", 11_778_287n, 8, 10n);
    const cl = feed("CHAINLINK", 117_763_701_888_317_600n, 18, 21_000n);
    const out = joinPriceFeeds([ref, rs, cl], LEDGER_TIME);
    expect(out.status).toBe("OK");
    if (out.status !== "OK") return;
    expect(out.network).toBe("MAIN");
    expect(out.source).toBe("REFLECTOR");
    expect(out.price18).toBe(scaleTo18(ref.atoms, 14));
    expect(out.ageSeconds).toBe(600n);
    expect(out.stale).toBe(false);
    expect(out.witnesses).toEqual(["REDSTONE", "CHAINLINK"]);
  });

  it("case 17: Reflector 16 min late with agreeing witnesses uses RedStone marked stale past 900 s", () => {
    const ref = feed("REFLECTOR", 117_768_283_527_42n, 14, 960n);
    const rs = feed("REDSTONE", 11_778_287n, 8, 1_000n);
    const cl = feed("CHAINLINK", 117_763_701_888_317_600n, 18, 21_000n);
    const out = joinPriceFeeds([ref, rs, cl], LEDGER_TIME);
    expect(out).toMatchObject({
      status: "OK",
      source: "REDSTONE",
      price18: scaleTo18(rs.atoms, 8),
      ageSeconds: 1_000n,
      stale: true,
      witnesses: ["CHAINLINK"],
    });
  });

  it("case 18: Reflector 3% away from both witnesses reports DISAGREE with no figure", () => {
    const ref = feed("REFLECTOR", 121_300_000_000_00n, 14, 60n);
    const rs = feed("REDSTONE", 11_778_287n, 8, 10n);
    const cl = feed("CHAINLINK", 117_763_701_888_317_600n, 18, 21_000n);
    const out = joinPriceFeeds([ref, rs, cl], LEDGER_TIME);
    expect(out.status).toBe("DISAGREE");
    expect("price18" in out).toBe(false);
  });

  it("case 19: all three feeds down reports NOT_KNOWN", () => {
    expect(joinPriceFeeds([], LEDGER_TIME)).toMatchObject({ status: "NOT_KNOWN", reason: "NO_FEEDS" });
  });

  it("case 20: rejects zero, negative, and timestamps 10 min in the future", () => {
    const zero = feed("REFLECTOR", 0n, 14, 10n);
    const neg = feed("REDSTONE", -5n, 8, 10n);
    const future: FeedReading = { ...feed("CHAINLINK", 1_000_000_000_000_000_000n, 18, 0n), feedTime: LEDGER_TIME + 600n };
    const out = joinPriceFeeds([zero, neg, future], LEDGER_TIME);
    expect(out.status).toBe("NOT_KNOWN");
    expect(out.rejected.map((r) => [r.source, r.reason])).toEqual([
      ["REFLECTOR", "NON_POSITIVE_PRICE"],
      ["REDSTONE", "NON_POSITIVE_PRICE"],
      ["CHAINLINK", "FUTURE_TIMESTAMP"],
    ]);
  });

  it("case 32: a feed capped at 1.00 while others show 0.90 disagrees with no figure", () => {
    const ref = feed("REFLECTOR", 100_000_000_000_000n, 14, 10n);
    const rs = feed("REDSTONE", 90_000_000n, 8, 10n);
    const cl = feed("CHAINLINK", 900_000_000_000_000_000n, 18, 10n);
    expect(joinPriceFeeds([ref, rs, cl], LEDGER_TIME).status).toBe("DISAGREE");
  });

  it("case 50: uses ledgerTime, completely independent of server wall clock", () => {
    const ref = feed("REFLECTOR", 117_768_283_527_42n, 14, 120n);
    const rs = feed("REDSTONE", 11_778_287n, 8, 120n);
    const out = joinPriceFeeds([ref, rs], LEDGER_TIME);
    expect(out).toMatchObject({ status: "OK", ageSeconds: 120n });
  });

  it("case 25: single-market depth check blocks thin volume or pushed price", () => {
    const price = 200_000_000_000_000n; // 0.0002
    expect(checkSingleMarketDepth(price, 9_999_0000000n, price)).toEqual({ status: "NOT_KNOWN", reason: "THIN_VOLUME" });
    expect(checkSingleMarketDepth(price, 20_000_000_0000n, 190_000_000_000_000n)).toEqual({ status: "NOT_KNOWN", reason: "DEPTH_MISMATCH" });
    expect(checkSingleMarketDepth(price, 20_000_000_0000n, 196_000_000_000_000n)).toEqual({ status: "ONE_MARKET_ONLY", reason: null });
    expect(withinBps(100n, 101n, 100n)).toBe(true);
    expect(withinBps(100n, 102n, 100n)).toBe(false);
  });
});

describe("joinPriceFeeds, the figure is one source's own", () => {
  it("case 31: a dollar coin at 0.90 on every feed is shown as 0.90", () => {
    const out = joinPriceFeeds([
      feed("REFLECTOR", 90_000_000_000_000n, 14, 10n),
      feed("REDSTONE", 90_010_000n, 8, 10n),
    ], LEDGER_TIME);
    expect(out).toMatchObject({ status: "OK", price18: 900_000_000_000_000_000n });
  });

  it("needs one witness, names only those that agree, and never averages", () => {
    const out = joinPriceFeeds([
      feed("REFLECTOR", 100_000_000_000_000n, 14, 10n),
      feed("REDSTONE", 100_900_000n, 8, 10n),
      feed("CHAINLINK", 103_000_000n, 8, 10n),
    ], LEDGER_TIME);
    expect(out).toMatchObject({ status: "OK", price18: 1_000_000_000_000_000_000n, witnesses: ["REDSTONE"] });
  });

  it("gives no figure from a leader alone", () => {
    expect(joinPriceFeeds([feed("REFLECTOR", 100_000_000_000_000n, 14, 10n)], LEDGER_TIME))
      .toMatchObject({ status: "NOT_KNOWN", reason: "NO_WITNESS" });
  });
});
