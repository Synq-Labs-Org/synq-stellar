import { describe, expect, it } from "vitest";
import * as m from "../src/index.ts";
import * as f from "./fixtures.ts";

const code = (a: Partial<m.Observation>, b: Partial<m.Observation> = {}, config: Partial<m.GuardConfig> = {}, now = f.NOW) =>
  m.guardPrice([f.feed("A", a), f.feed("B", b)], f.guard(config), now).code;

describe("P07-T03 staleness and invalid prices", () => {
  it("P07-T03 accepts two fresh agreeing feeds without averaging them", () => {
    expect(m.guardPrice([f.feed("A"), f.feed("B", { value: 10_010_000n })], f.guard(), f.NOW))
      .toEqual({ code: "OK", low: 10_000_000n, high: 10_010_000n, decimals: 7, oldestFeedTime: 950n });
  });
  it("P07-T03 refuses an old price, at one second past the limit", () => {
    expect(code({ feedTime: 880n }, { feedTime: 880n })).toBe("OK");
    expect(code({ feedTime: 879n })).toBe("STALE_ORACLE");
    expect(code({ quality: "STALE" })).toBe("STALE_ORACLE");
  });
  it.each<[string, Partial<m.Observation>]>([
    ["zero", { value: 0n }], ["negative", { value: -1n }], ["absent", { value: null }],
    ["future timestamp", { feedTime: 1_006n }], ["zero timestamp", { feedTime: 0n }], ["no timestamp", { feedTime: null }],
    ["wrong decimals", { decimals: 6 }], ["wrong unit", { unit: "EUR" }], ["spoofed contract", { contract: f.addr("Z") }],
  ])("P07-T03 refuses %s as an invalid price", (_, over) => { expect(code(over)).toBe("INVALID_PRICE"); });

  it("P07-T03 refuses a single, missing or duplicated source", () => {
    expect(code({}, { quality: "MISSING", value: null })).toBe("MISSING_FEED");
    expect(m.guardPrice([], f.guard(), f.NOW).code).toBe("MISSING_FEED");
    expect(m.guardPrice([f.feed("A"), f.feed("A", { id: "price:USDC/USD" })], f.guard(), f.NOW).code).toBe("MISSING_FEED");
    expect(() => code({}, {}, { minSources: 1 })).toThrow("GUARD_CONFIG_INVALID");
  });
  it("P07-T03 drops a stale third feed when two fresh ones remain", () => {
    expect(m.guardPrice([f.feed("A"), f.feed("B"), f.feed("C", { feedTime: 1n })], f.guard(), f.NOW).code).toBe("OK");
  });
});

describe("P07-T04 divergence", () => {
  it("P07-T04 refuses disagreement beyond the limit, measured against the lower price", () => {
    expect(code({}, { value: 10_200_000n })).toBe("OK");
    expect(code({}, { value: 10_200_001n })).toBe("ORACLE_DIVERGENCE");
    expect(code({ value: 10_200_001n })).toBe("ORACLE_DIVERGENCE");
  });
  it("P07-T04 refuses when any pair of three disagrees, even with two in agreement", () => {
    expect(m.guardPrice([f.feed("A"), f.feed("B"), f.feed("C", { value: 11_000_000n })], f.guard(), f.NOW).code).toBe("ORACLE_DIVERGENCE");
  });
  it("P07-T04 compares different precisions exactly", () => {
    const sources = [{ source: "fixture-feed-A", contract: f.addr("A"), decimals: 7 }, { source: "fixture-feed-B", contract: f.addr("B"), decimals: 12 }];
    expect(code({}, { decimals: 12, value: 1_020_000_000_000n }, { sources })).toBe("OK");
    expect(code({}, { decimals: 12, value: 1_020_000_000_001n }, { sources })).toBe("ORACLE_DIVERGENCE");
  });
  it("P07-T04 guards a depeg even when the feeds agree", () => {
    const peg = { atoms: 1n, decimals: 0, maxDevBps: 100 };
    expect(code({ value: 9_900_000n }, { value: 9_900_000n }, { peg })).toBe("OK");
    expect(code({ value: 9_899_999n }, { value: 9_899_999n }, { peg })).toBe("DEPEG_GUARD");
  });
});
