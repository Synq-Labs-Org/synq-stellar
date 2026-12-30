// LOCAL_UNIT: fixture data, plus the contract source in this repository for the ticket layout.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as k from "../src/index.ts";
import * as f from "./fixtures.ts";

const VENUE = f.POOL;
const venueSnapshot = (over: Partial<k.DecisionSnapshot> = {}) =>
  f.snapshot({ pools: [{ pool: VENUE, wasmHash: f.WASM, kind: "VENUE" }], ...over });
const lease = [f.rootLease({ actions: 255 })];
const enter = (over: Partial<k.MovePlan> = {}) => f.supply({ action: "ENTER", amount: 60n, minEffect: 59n, ...over });
const exit = (over: Partial<k.MovePlan> = {}) => f.supply({ action: "EXIT", amount: 60n, minEffect: 59n, ...over });
const held = f.vaultState({ idle: 1_000n, positions: [{ pool: VENUE, value: 60n }] });

const why = (input: {
  plan: k.CandidatePlan; mandate?: k.ActiveMandate; state?: k.VaultState; snapshot?: k.DecisionSnapshot; lease?: k.LeaseChain;
}) => f.reasons(k.evaluate(input.plan, input.mandate ?? f.mandate(), input.state ?? f.vaultState(), input.lease ?? lease,
  input.snapshot ?? venueSnapshot(), f.NOW));

describe("ENTER and EXIT", () => {
  it("allows both and issues tickets with bits 64 and 128", () => {
    for (const [plan, bit] of [[enter(), 64], [exit(), 128]] as const) {
      const out = k.evaluate(plan, f.mandate(), held, lease, venueSnapshot(), f.NOW);
      expect(out).toMatchObject({ verdict: "ALLOW", ticket: { action: bit, asset: f.ASSET, amount: 60n } });
    }
  });

  it("gates ENTER like SUPPLY", () => {
    const stale = venueSnapshot({ oracle: { code: "STALE_ORACLE", maxAge: 120n, maxDevBps: 200, oldestFeedTime: null } });
    expect(why({ plan: enter(), snapshot: stale })).toEqual(["STALE_ORACLE"]);
    expect(why({ plan: enter(), state: f.vaultState({ periodSpent: 41n }) })).toEqual(["PERIOD_LIMIT_EXCEEDED"]);
    expect(why({ plan: enter(), lease: [f.rootLease({ actions: 255, spent: 41n })] })).toEqual(["LEASE_BUDGET_EXCEEDED"]);
    expect(why({ plan: enter(), state: f.vaultState({ idle: 60n }) })).toContain("MIN_LIQUIDITY");
    expect(why({ plan: enter(), state: f.vaultState({ idle: 70n }) })).toEqual(["EXPOSURE_LIMIT"]);
    expect(why({ plan: enter(), lease: [f.rootLease()] })).toEqual(["ACTION_NOT_ALLOWED"]);
  });

  it("does not enter a venue reported closed, and still exits it", () => {
    const closed = venueSnapshot({ pools: [{ pool: VENUE, wasmHash: f.WASM, kind: "VENUE", open: false }] });
    expect(why({ plan: enter(), snapshot: closed })).toEqual(["POOL_NOT_OPEN"]);
    expect(why({ plan: exit(), snapshot: closed, state: held })).toEqual([]);
  });

  it("lets EXIT out like WITHDRAW, without budget or a price", () => {
    const stale = venueSnapshot({ oracle: { code: "STALE_ORACLE", maxAge: 120n, maxDevBps: 200, oldestFeedTime: null } });
    expect(why({
      plan: exit(), snapshot: stale, state: { ...held, periodSpent: 100n }, lease: [f.rootLease({ actions: 255, spent: 100n })],
    })).toEqual([]);
    expect(why({ plan: exit({ amount: 61n, minEffect: 60n }), state: held })).toEqual(["POSITION_INSUFFICIENT"]);
  });

  it("requires a minimum effect within the mandate's deviation bound", () => {
    // 200 bps of 60 rounds up to a floor of 59.
    expect(why({ plan: enter({ minEffect: 58n }) })).toEqual(["MIN_EFFECT_TOO_LOW"]);
    expect(why({ plan: exit({ minEffect: 58n }), state: held })).toEqual(["MIN_EFFECT_TOO_LOW"]);
  });

  it("refuses venue actions on a pool and pool actions on a venue", () => {
    expect(why({ plan: enter(), snapshot: f.snapshot() })).toEqual(["ACTION_KIND_MISMATCH"]);
    expect(why({ plan: exit(), snapshot: f.snapshot(), state: held })).toEqual(["ACTION_KIND_MISMATCH"]);
    for (const action of ["SUPPLY", "WITHDRAW"] as const) {
      expect(why({ plan: f.supply({ action }), state: held })).toContain("ACTION_KIND_MISMATCH");
    }
  });

  it("shares the contract's list of actions that add risk", () => {
    const source = readFileSync(new URL("../../../contracts/common/src/lib.rs", import.meta.url), "utf8");
    const body = /fn consumes_budget\(a: u32\) -> bool \{([^}]*)\}/.exec(source)![1]!;
    const contract = [...body.matchAll(/a == (\w+)/g)].map((m) => m[1]!).sort();
    expect((Object.keys(k.ACTION) as k.ActionName[]).filter(k.addsRisk).sort()).toEqual(contract);
  });

  it("parses them at the boundary", () => {
    const json = { ...enter(), deadline: "1500", leaseId: "1", amount: "60", minEffect: "59" };
    expect(k.parsePlan(json)).toEqual(enter());
  });

  it("matches the contract's action bits and Ticket fields", () => {
    const source = readFileSync(new URL("../../../contracts/common/src/lib.rs", import.meta.url), "utf8");
    for (const [name, bit] of Object.entries(k.ACTION)) expect(source).toContain(`pub const ${name}: u32 = ${bit};`);
    const body = /pub struct Ticket \{([^}]*)\}/.exec(source)![1]!;
    const types: Record<string, string> = { Address: "address", u64: "u64", u32: "u32", i128: "i128", "BytesN<32>": "bytes32" };
    const fields = [...body.matchAll(/pub (\w+): ([\w<>]+),/g)].map((m) => [m[1]!, types[m[2]!]!] as const)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const ticket = k.ticketFor(enter() as k.MovePlan);
    expect(k.ticketArgs(ticket).map((a) => [a.name, a.type])).toEqual(fields);
  });
});
