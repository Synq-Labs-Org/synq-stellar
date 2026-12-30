import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as k from "../src/index.ts";
import * as f from "./fixtures.ts";

const run = (o: {
  plan?: k.CandidatePlan; mandate?: k.ActiveMandate; state?: k.VaultState; chain?: k.LeaseChain;
  snapshot?: k.DecisionSnapshot; now?: k.Now;
} = {}) => k.evaluate(o.plan ?? f.supply(), o.mandate ?? f.mandate(), o.state ?? f.vaultState(),
  o.chain ?? [f.rootLease()], o.snapshot ?? f.snapshot(), o.now ?? f.NOW);
const why = (o: Parameters<typeof run>[0]) => f.reasons(run(o));

describe("kernel refusals", () => {
  it.each<[k.DenyReason, Parameters<typeof run>[0]]>([
    ["NETWORK_MISMATCH", { plan: f.supply({ networkId: f.hex("9") }) }],
    ["VAULT_MISMATCH", { plan: f.supply({ vault: f.addr("W") }) }],
    ["MANDATE_HASH_MISMATCH", { plan: f.supply({ mandateHash: f.hex("9") }) }],
    ["EPOCH_MISMATCH", { plan: f.supply({ epoch: 2 }) }],
    ["MANDATE_PAUSED", { mandate: { ...f.mandate(), paused: true } }],
    ["AGENT_REVOKED", { mandate: { ...f.mandate(), agentRevoked: true } }],
    ["LEASE_REVOKED", { chain: [f.rootLease({ revoked: true })] }],
    ["ACTION_NOT_ALLOWED", { chain: [f.rootLease({ actions: k.ACTION.WITHDRAW })] }],
    ["ASSET_NOT_ALLOWED", { plan: f.supply({ asset: f.DEBT_ASSET }) }],
    ["POOL_NOT_ALLOWED", { plan: f.supply({ pool: f.OTHER_POOL }) }],
    ["POOL_WASM_MISMATCH", { snapshot: f.snapshot({ pools: [{ pool: f.POOL, wasmHash: f.hex("9") }] }) }],
    ["NONCE_USED", { state: f.vaultState({ usedNonces: [f.hex("7")] }) }],
    ["ACTION_LIMIT_EXCEEDED", { plan: f.supply({ amount: 101n }) }],
    ["PERIOD_LIMIT_EXCEEDED", { state: f.vaultState({ periodSpent: 41n }) }],
    ["LEASE_BUDGET_EXCEEDED", { chain: [f.rootLease({ spent: 41n })] }],
    ["MIN_LIQUIDITY", { state: f.vaultState({ idle: 100n, pendingExitClaims: 31n }) }],
    ["EXPOSURE_LIMIT", { state: f.vaultState({ idle: 300n, positions: [{ pool: f.POOL, value: 700n }, { pool: f.OTHER_POOL, value: 0n }] }), plan: f.supply({ amount: 100n }) , mandate: f.mandate({ pools: [{ pool: f.POOL, wasmHash: f.WASM, maxExposureBps: 7_500 }] }) }],
    ["DEADLINE_BEYOND_AUTHORITY", { plan: f.supply({ deadline: 2_001n }) }],
    ["SNAPSHOT_MISMATCH", { plan: f.supply({ snapshotHash: f.hex("9") }) }],
    ["SNAPSHOT_EXPIRED", { now: { time: 2_000n, ledger: 500 } }],
    ["PLAN_EXPIRED", { now: { time: 1_500n, ledger: 500 } }],
  ])("denies with %s", (reason, o) => { expect(why(o)).toContain(reason); });

  it("adds nothing to a lending pool that is closed or whose state was not read, and still lets money out", () => {
    const debt = f.mandate({ debt: { asset: f.DEBT_ASSET, maxDebt: 80n, minHealthBps: 15_000 } });
    const pool = { pool: f.POOL, wasmHash: f.WASM };
    for (const pools of [[pool], [{ ...pool, open: false }], [{ ...pool, open: true }, { ...pool, open: false }]]) {
      const snapshot = f.snapshot({ pools });
      expect(why({ snapshot })).toEqual(["POOL_NOT_OPEN"]);
      expect(why({ snapshot, mandate: debt, plan: f.supply({ action: "SUPPLY_COLLATERAL" }) })).toEqual(["POOL_NOT_OPEN"]);
      expect(why({ snapshot, mandate: debt, state: f.vaultState({ healthBps: 20_000 }), plan: f.supply({ action: "BORROW", asset: f.DEBT_ASSET }) })).toEqual(["POOL_NOT_OPEN"]);
      const held = f.vaultState({ positions: [{ pool: f.POOL, value: 60n }], debt: 60n, healthBps: 20_000 });
      expect(why({ snapshot, state: held, plan: f.supply({ action: "WITHDRAW" }) })).toEqual([]);
      expect(why({ snapshot, state: held, mandate: debt, plan: f.supply({ action: "WITHDRAW_COLLATERAL" }) })).toEqual([]);
      expect(why({ snapshot, state: held, mandate: debt, plan: f.supply({ action: "REPAY", asset: f.DEBT_ASSET }) })).toEqual([]);
    }
  });

  it("reports every reason in the declared order", () => {
    const all = why({ plan: f.supply({ epoch: 2, amount: 101n, networkId: f.hex("9") }), mandate: { ...f.mandate(), paused: true } });
    expect(all).toEqual(["NETWORK_MISMATCH", "EPOCH_MISMATCH", "MANDATE_PAUSED", "ACTION_LIMIT_EXCEEDED",
      "PERIOD_LIMIT_EXCEEDED", "LEASE_BUDGET_EXCEEDED"]);
  });

  it("refuses borrowing in an ordinary vault and allows it only under a debt rule", () => {
    const plan = f.supply({ action: "BORROW", asset: f.DEBT_ASSET });
    expect(why({ plan })).toContain("BORROW_NOT_PERMITTED");
    const mandate = f.mandate({ debt: { asset: f.DEBT_ASSET, maxDebt: 80n, minHealthBps: 15_000 } });
    expect(run({ plan, mandate, state: f.vaultState({ healthBps: 20_000 }) }).verdict).toBe("ALLOW");
    expect(why({ plan, mandate, state: f.vaultState({ healthBps: 20_000, debt: 21n }) })).toEqual(["DEBT_LIMIT_EXCEEDED"]);
    expect(why({ plan, mandate })).toEqual(["HEALTH_TOO_LOW"]);
    expect(why({ state: f.vaultState({ debt: 1n }), mandate })).toEqual(["UNPRICED_POSITION"]);
  });

  it("lets a repayment clear a debt that accrued interest, by at most 10 bps", () => {
    const mandate = f.mandate({ debt: { asset: f.DEBT_ASSET, maxDebt: 80n, minHealthBps: 15_000 } });
    const repay = (amount: bigint, debt: bigint) => why({ plan: f.supply({ action: "REPAY", asset: f.DEBT_ASSET, amount }), mandate, state: f.vaultState({ debt }) });
    expect(repay(21n, 20n)).toEqual([]);
    expect(repay(22n, 20n)).toEqual(["INVALID_AMOUNT"]);
    expect(repay(1n, 0n)).toEqual(["INVALID_AMOUNT"]);
  });

  it("P07-T03 stale or zero price denies risk-adding actions but not an exit", () => {
    const stale = f.snapshot({ oracle: { code: "STALE_ORACLE", maxAge: 120n, maxDevBps: 200, oldestFeedTime: null } });
    const zero = f.snapshot({ oracle: { code: "INVALID_PRICE", maxAge: 120n, maxDevBps: 200, oldestFeedTime: null } });
    expect(why({ snapshot: stale })).toEqual(["STALE_ORACLE"]);
    expect(why({ snapshot: zero })).toEqual(["INVALID_PRICE"]);
    expect(why({ now: { time: 1_071n, ledger: 500 } })).toEqual(["STALE_ORACLE"]);
    const exit = f.supply({ action: "WITHDRAW" });
    expect(run({ plan: exit, snapshot: stale, state: f.vaultState({ positions: [{ pool: f.POOL, value: 60n }] }) }).verdict).toBe("ALLOW");
  });

  it("P07-T04 divergence denies new risk and refuses looser oracle limits", () => {
    const oracle = { code: "ORACLE_DIVERGENCE", maxAge: 120n, maxDevBps: 200, oldestFeedTime: null } as const;
    expect(why({ snapshot: f.snapshot({ oracle }) })).toEqual(["ORACLE_DIVERGENCE"]);
    const loose = f.snapshot({ oracle: { code: "OK", maxAge: 120n, maxDevBps: 500, oldestFeedTime: 950n } });
    expect(why({ snapshot: loose })).toEqual(["ORACLE_LIMITS_MISMATCH"]);
  });

  it("allows HOLD with no ticket, even when paused", () => {
    const { networkId, vault, mandateHash, epoch, snapshotHash, deadline } = f.supply();
    const plan: k.CandidatePlan = { schemaVersion: 1, action: "HOLD", networkId, vault, mandateHash, epoch, snapshotHash, deadline };
    expect(run({ plan, mandate: { ...f.mandate(), paused: true } })).toEqual({ verdict: "ALLOW", ticket: null });
  });

  it("parses a JSON plan and refuses numbers, extra fields and signs", () => {
    const wire = { ...f.supply(), deadline: "1500", leaseId: "1", amount: "60", minEffect: "59" };
    expect(k.parsePlan(wire)).toEqual(f.supply());
    for (const bad of [{ ...wire, amount: 60 }, { ...wire, amount: "-1" }, { ...wire, recipient: f.AGENT }, null]) {
      expect(() => k.parsePlan(bad)).toThrow("PLAN_INVALID");
    }
  });
});

describe("P06-T03 reservation race: two 60-unit requests under a 100-unit cap", () => {
  const a = f.supply({ nonce: f.hex("a") });
  const b = f.supply({ nonce: f.hex("b") });
  const entry = (p: k.MovePlan): k.Outstanding => ({ nonce: p.nonce, leaseId: p.leaseId, pool: p.pool, amount: p.amount });

  it.each([["A then B", a, b], ["B then A", b, a]])("P06-T03 %s: only the first is reserved", (_, first, second) => {
    let ledger = k.newReservations(100n);
    // Both were evaluated against the same empty state, so both look allowed.
    expect([run({ plan: first }).verdict, run({ plan: second }).verdict]).toEqual(["ALLOW", "ALLOW"]);
    ledger = k.reserve(ledger, entry(first));
    expect(() => k.reserve(ledger, entry(second))).toThrow("BUDGET_EXCEEDED");
    expect(why({ plan: second, state: f.vaultState({ outstanding: ledger.open }) }))
      .toEqual(["PERIOD_LIMIT_EXCEEDED", "LEASE_BUDGET_EXCEEDED"]);
    expect([ledger.available, ledger.reserved, ledger.spent]).toEqual([40n, 60n, 0n]);
  });

  it("P06-T03 total = available + reserved + spent under any sequence", () => {
    const op = fc.record({ reserve: fc.boolean(), id: fc.integer({ min: 0, max: 5 }), amount: fc.bigInt({ min: 0n, max: 80n }) });
    fc.assert(fc.property(fc.array(op, { maxLength: 30 }), (ops) => {
      let s = k.newReservations(100n);
      for (const o of ops) {
        try {
          s = o.reserve ? k.reserve(s, { nonce: String(o.id), leaseId: 1n, pool: f.POOL, amount: o.amount }) : k.settle(s, String(o.id), o.amount);
        } catch { /* a refused transition leaves the state unchanged */ }
        expect(s.total).toBe(s.available + s.reserved + s.spent);
        expect(s.reserved).toBe(s.open.reduce((sum, e) => sum + e.amount, 0n));
        expect(s.available >= 0n && s.reserved >= 0n && s.spent >= 0n).toBe(true);
      }
    }));
  });
});

describe("P06-T04 child leases only narrow", () => {
  const amount = fc.bigInt({ min: 0n, max: 150n });
  const request = fc.record({
    id: fc.constant(2n), holder: fc.constant(f.AGENT), actions: fc.integer({ min: 0, max: 127 }),
    pools: fc.subarray([f.POOL, f.OTHER_POOL]), maxAction: amount, budget: amount,
    expiresAt: fc.bigInt({ min: 0n, max: 6_000n }),
  });
  const parentArb = fc.record({ actions: fc.integer({ min: 1, max: 63 }), maxAction: amount, spent: fc.bigInt({ min: 0n, max: 100n }) })
    .map((o) => f.rootLease(o));

  it("P06-T04 an opened child is never wider, and open plus close conserves the parent budget", () => {
    let opened = 0;
    fc.assert(fc.property(parentArb, request, (parent, r) => {
      let result;
      try { result = k.openChild(parent, parent.holder, r, f.NOW.time); } catch (e) {
        expect((e as Error).message).toBe("LEASE_NOT_NARROWED");
        return;
      }
      opened += 1;
      const { child } = result;
      expect(child.actions & ~parent.actions).toBe(0);
      expect(child.pools.every((p) => parent.pools.includes(p))).toBe(true);
      expect(child.maxAction <= parent.maxAction && child.expiresAt <= parent.expiresAt).toBe(true);
      expect(result.parent.spent + result.parent.reserved <= parent.budget).toBe(true);
      const closed = k.closeChild(result.parent, child);
      expect(closed.parent).toEqual(parent);
      expect(() => k.closeChild(closed.parent, closed.child)).toThrow("LEASE_ALREADY_CLOSED");
    }), { numRuns: 3000 });
    expect(opened).toBeGreaterThan(0);
  });

  it("P06-T04 the kernel denies a forged wider child", () => {
    const parent = f.rootLease({ actions: k.ACTION.WITHDRAW, reserved: 100n });
    const child = f.rootLease({ id: 2n, parent: 1n, depth: 1 });
    expect(why({ plan: f.supply({ leaseId: 2n }), chain: [child, parent] })).toContain("LEASE_CHAIN_INVALID");
    expect(why({ plan: f.supply({ leaseId: 2n }), chain: [child] })).toContain("LEASE_CHAIN_INVALID");
  });
});
