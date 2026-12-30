// LOCAL_UNIT: pure functions, no network. The pricing inputs are fixtures.
import { describe, expect, it } from "vitest";
import {
  MANIFEST, ONE, YEAR, checkHorizon, exposureReports, factor, floorValue, priceInShares, quoteEnter, quoteExit,
  type Composition, type Pricing,
} from "../src/index.ts";

const DAY = 86_400n;
const now = 1_000_000n;
const pricing: Pricing = {
  ibtRate: 10n ** 27n, face: ONE, maturity: now + 30n * DAY, feeRate: ONE / 100n, now,
};
const offer = { impliedRate: (ONE * 8n) / 100n, fillable: 1_000_0000000n, expiry: pricing.maturity };

describe("discounting", () => {
  it("is a lower bound of the exact factor, like the contract", () => {
    expect(factor(ONE / 10n, YEAR)).toBeLessThanOrEqual((ONE * 11n) / 10n);
    expect((ONE * 11n) / 10n - factor(ONE / 10n, YEAR)).toBeLessThan(1_000n);
    expect(factor(ONE, 5n * YEAR)).toBeLessThanOrEqual(32n * ONE);
    expect(factor(ONE / 10n, 0n)).toBe(ONE);
  });
  it("values before maturity below the redeemable amount and equal to it after", () => {
    const v = floorValue(100_0000000n, ONE / 10n, now, pricing.maturity);
    expect(v).toBeLessThan(100_0000000n);
    expect(v).toBeGreaterThan(99_0000000n);
    expect(floorValue(100_0000000n, ONE / 10n, pricing.maturity, pricing.maturity)).toBe(100_0000000n);
  });
});

describe("quotes against developer orders", () => {
  it("reproduces the amount the venue bought in the local upstream test (spent 100, 8%, 30 days)", () => {
    // LOCAL_UPSTREAM: 18-decimal mock market, spent 1_000_000_000 shares, PT 100628414183736013027 = shares * 1e11.
    const q = quoteEnter(pricing, [offer], 100_0000000n, 50n);
    expect(q.out).toBeGreaterThan(100_6283000n);
    expect(q.out).toBeLessThan(100_6285000n);
    expect(q).toMatchObject({ complete: true, liquidity: "DEVELOPER_CONTROLLED" });
    expect(q.minOut).toBe((q.out * 9_950n) / 10_000n);
  });
  it("is incomplete when the listed size is too small, and empty with no live order", () => {
    expect(quoteEnter(pricing, [{ ...offer, fillable: 10_0000000n }], 100_0000000n, 0n))
      .toMatchObject({ out: 10_0000000n, complete: false });
    expect(quoteExit(pricing, [{ ...offer, expiry: now }], 100_0000000n, 0n)).toMatchObject({ out: 0n, in: 0n });
  });
  it("sells below par and above the floor", () => {
    const bid = { ...offer, impliedRate: (ONE * 9n) / 100n };
    const q = quoteExit(pricing, [bid], 100_0000000n, 0n);
    expect(q.out).toBeLessThan(100_0000000n);
    expect(q.out).toBeGreaterThan(floorValue(100_0000000n, ONE / 10n, now, pricing.maturity));
    expect(priceInShares(pricing, 0n)).toBe(ONE);
  });
});

describe("P10-T05 mandate horizon", () => {
  const base = { now, maturity: now + 30n * DAY, positionPt: 100n };
  it("denies when the horizon is shorter than maturity and there is no exit", () => {
    expect(checkHorizon({ ...base, liquidityHorizon: now + 7n * DAY, serviceablePt: 0n }))
      .toEqual({ allowed: false, reason: "NO_EXIT_BEFORE_HORIZON" });
    expect(checkHorizon({ ...base, liquidityHorizon: now + 7n * DAY, serviceablePt: 99n }).allowed).toBe(false);
    expect(checkHorizon({ ...base, liquidityHorizon: now + 7n * DAY, serviceablePt: null }))
      .toEqual({ allowed: false, reason: "EXIT_UNKNOWN" });
    expect(checkHorizon({ ...base, liquidityHorizon: base.maturity - 1n, serviceablePt: 0n }).allowed).toBe(false);
  });
  it("allows when maturity is inside the horizon, or a full exit exists, and says it is not guaranteed", () => {
    expect(checkHorizon({ ...base, liquidityHorizon: base.maturity, serviceablePt: 0n }).allowed).toBe(true);
    expect(checkHorizon({ ...base, liquidityHorizon: now + 7n * DAY, serviceablePt: 100n }))
      .toMatchObject({ allowed: true, reason: "EARLY_EXIT_AVAILABLE" });
  });
  it("denies a matured market and bad input", () => {
    expect(checkHorizon({ ...base, now: base.maturity, liquidityHorizon: base.maturity + DAY, serviceablePt: 100n }))
      .toEqual({ allowed: false, reason: "MATURED" });
    expect(checkHorizon({ ...base, liquidityHorizon: now - 1n, serviceablePt: 100n }))
      .toEqual({ allowed: false, reason: "BAD_INPUT" });
  });
});

describe("manifest and exposure", () => {
  it("offers only ENTER and EXIT", () => {
    expect(MANIFEST.actions).toEqual(["ENTER", "EXIT"]);
  });
  const full: Composition = {
    venue: { address: "venue", wasmHash: "v" }, engine: { wasmHash: "e" }, spectraAdmin: "admin", assetIssuer: "issuer",
    pt: { address: "pt", wasmHash: "p", wrapper: { address: "wrapper", wasmHash: "w",
      pool: { address: "pool", facts: { wasmHash: "c", oracle: "o", admin: "a" } } } },
  };
  it("reports the four layers, one chained into the next", () => {
    const r = exposureReports(full);
    expect(r.map((x) => [x.node, x.underlying?.[0]?.node])).toEqual(
      [["venue", "pt"], ["pt", "wrapper"], ["wrapper", "pool"], ["pool", undefined]]);
    expect(r.at(-1)!.underlying).toEqual([]);
  });
  it("reports null, not empty, for what could not be read", () => {
    expect(exposureReports({ ...full, pt: null })).toMatchObject([{ node: "venue", underlying: null }]);
    const unread = { ...full, pt: { ...full.pt!, wrapper: { ...full.pt!.wrapper!, pool: null } } };
    expect(exposureReports(unread).at(-1)).toMatchObject({ node: "wrapper", underlying: null });
    const noFacts = { ...full, pt: { ...full.pt!, wrapper: { ...full.pt!.wrapper!, pool: { address: "pool", facts: null } } } };
    expect(exposureReports(noFacts).at(-1)).toMatchObject({ node: "pool", underlying: null });
  });
});
