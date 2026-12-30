// LOCAL_UNIT: fixture data; contracts/README.md is read for the released venue hash. P10-T05.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { termsHash } from "../../mandate/src/terms.ts";
import * as k from "../src/index.ts";
import * as f from "./fixtures.ts";

const RELEASE = /sync_venue_spectra\.wasm \| \d+ \| `([0-9a-f]{64})`/.exec(
  readFileSync(new URL("../../../contracts/README.md", import.meta.url), "utf8"))![1]!;
const DAY = 86_400n;
const terms: k.SignedTerms = {
  schema: 1, objective: "keep cash reachable", horizonDays: 90, maxExitDays: 7, assets: [f.ASSET],
  protocols: ["spectra"], sourceMessageIds: ["m1"],
};
const mandate = (over: Partial<k.MandateParams> = {}, signed: k.SignedTerms | null = terms): k.ActiveMandate => {
  const base = f.mandate({
    pools: [{ pool: f.POOL, wasmHash: RELEASE, maxExposureBps: 8_000 }], termsHash: termsHash(terms),
    expiresAt: 100n * DAY, ...over,
  });
  return signed ? { ...base, terms: signed } : base;
};
const HORIZON = f.NOW.time + 7n * DAY;
const term = (over: Partial<k.VenueTerm> = {}): k.VenueTerm =>
  ({ maturity: HORIZON + 1n, exitableValue: 0n, observedAt: f.NOW.time - 10n, ...over });
const snap = (t: k.VenueTerm | undefined, wasmHash = RELEASE) =>
  f.snapshot({ pools: [{ pool: f.POOL, wasmHash, kind: "VENUE", ...(t ? { term: t } : {}) }] });
const lease = [f.rootLease({ actions: 255 })];
const plan = (action: "ENTER" | "EXIT" = "ENTER") => f.supply({ action, amount: 60n, minEffect: 59n });
const why = (s: k.DecisionSnapshot, m = mandate(), state = f.vaultState(), action: "ENTER" | "EXIT" = "ENTER") =>
  f.reasons(k.evaluate(plan(action), m, state, lease, s, f.NOW));

describe("maturity against the mandate's liquidity horizon", () => {
  it("knows the released venue build", () => {
    expect(k.MATURITY_VENUE_CODE.has(RELEASE)).toBe(true);
  });
  it("hashes terms the same way the mandate package does", () => {
    expect(k.contentHash(terms)).toBe(termsHash(terms));
  });
  it("denies a maturity beyond the horizon with no early exit", () => {
    expect(why(snap(term()))).toEqual(["NO_EXIT_BEFORE_HORIZON"]);
    expect(why(snap(term({ exitableValue: 59n })))).toEqual(["NO_EXIT_BEFORE_HORIZON"]);
  });
  it("counts what is already held and what is in flight against the early exit", () => {
    const held = f.vaultState({ positions: [{ pool: f.POOL, value: 10n }] });
    expect(why(snap(term({ exitableValue: 69n })), mandate(), held)).toEqual(["NO_EXIT_BEFORE_HORIZON"]);
    expect(why(snap(term({ exitableValue: 70n })), mandate(), held)).toEqual([]);
    const flying = f.vaultState({ outstanding: [{ nonce: f.hex("8"), leaseId: 1n, pool: f.POOL, amount: 5n }] });
    expect(why(snap(term({ exitableValue: 64n })), mandate(), flying)).toEqual(["NO_EXIT_BEFORE_HORIZON"]);
    expect(why(snap(term({ exitableValue: 65n })), mandate(), flying)).toEqual([]);
  });
  it("allows maturity at the horizon, or a full early exit beyond it", () => {
    expect(why(snap(term({ maturity: HORIZON })))).toEqual([]);
    expect(why(snap(term({ exitableValue: 60n })))).toEqual([]);
  });
  it("never lets the horizon pass the mandate's expiry", () => {
    const m = mandate({ expiresAt: f.NOW.time + DAY });
    expect(why(snap(term({ maturity: f.NOW.time + 2n * DAY })), m)).toEqual(["NO_EXIT_BEFORE_HORIZON"]);
  });
  it("fails closed without maturity data, also when the reader does not say it is a venue with a term", () => {
    expect(why(snap(undefined))).toEqual(["MATURITY_DATA_MISSING"]);
    const partial = { maturity: HORIZON, observedAt: f.NOW.time } as k.VenueTerm;
    expect(why(snap(partial))).toEqual(["MATURITY_DATA_MISSING"]);
    const text = { ...term(), maturity: "1" as unknown as bigint };
    expect(why(snap(text))).toEqual(["MATURITY_DATA_MISSING"]);
  });
  it("fails closed on stale, future or matured data", () => {
    const short = { maturity: HORIZON };
    expect(why(snap(term({ ...short, observedAt: f.NOW.time - 120n })))).toEqual([]);
    expect(why(snap(term({ ...short, observedAt: f.NOW.time - 121n })))).toEqual(["MATURITY_DATA_STALE"]);
    expect(why(snap(term({ ...short, observedAt: f.NOW.time + 1n })))).toEqual(["MATURITY_DATA_STALE"]);
    expect(why(snap(term({ maturity: f.NOW.time })))).toEqual(["MARKET_MATURED"]);
  });
  it("fails closed when the signed horizon cannot be established", () => {
    const s = snap(term({ exitableValue: 1_000n }));
    expect(why(s, mandate({}, null))).toEqual(["LIQUIDITY_HORIZON_UNKNOWN"]);
    expect(why(s, mandate({}, { ...terms, maxExitDays: 3_650 }))).toEqual(["LIQUIDITY_HORIZON_UNKNOWN"]);
    expect(why(s, mandate({ termsHash: f.hex("5") }))).toEqual(["LIQUIDITY_HORIZON_UNKNOWN"]);
  });
  it("applies to any venue the reader reports a term for", () => {
    const m = mandate({ pools: [{ pool: f.POOL, wasmHash: f.WASM, maxExposureBps: 8_000 }] });
    expect(why(snap(term(), f.WASM), m)).toEqual(["NO_EXIT_BEFORE_HORIZON"]);
    expect(why(snap(undefined, f.WASM), m)).toEqual([]);
  });
  it("does not hold back an exit", () => {
    const held = f.vaultState({ positions: [{ pool: f.POOL, value: 60n }] });
    expect(why(snap(undefined), mandate({}, null), held, "EXIT")).toEqual([]);
  });
});
