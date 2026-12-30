// LOCAL_UNIT property tests over synthetic inputs.
import { evaluate, type Lease } from "@sync-stellar/kernel";
import { buildGraph, concentration } from "@sync-stellar/risk-graph";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { optimise, serializeRequest, toKernelPlan, type Candidate, type Request } from "../src/index.ts";
import {
  AGENT, BLEND, DEFINDEX, NOW, HORIZON, SPECTRA, blend, constraints, defindex, fees, hex, mandate, request, spectra,
  vaultState, REPORTS, ISSUER,
} from "./fixtures.ts";

const RUNS = { numRuns: 150, seed: 20_261_223 };
const atoms = (max: number) => fc.integer({ min: 0, max }).map(BigInt);
const bps = fc.integer({ min: 0, max: 10_000 });

interface World {
  idle: bigint; held: bigint[]; caps: number[]; rates: number[]; feeBps: number; minLiquid: number; maxAction: bigint;
  period: bigint; budget: bigint; pending: bigint; fixed: bigint; margin: bigint; lossBps: number; limit: number;
}
const world: fc.Arbitrary<World> = fc.record({
  idle: atoms(100_000_000), held: fc.array(fc.oneof(fc.constant(0n), atoms(50_000_000)), { minLength: 3, maxLength: 3 }),
  caps: fc.array(bps, { minLength: 3, maxLength: 3 }), rates: fc.array(fc.integer({ min: 0, max: 3_000 }), { minLength: 3, maxLength: 3 }),
  feeBps: fc.integer({ min: 0, max: 100 }), minLiquid: bps, maxAction: atoms(200_000_000), period: atoms(200_000_000),
  budget: atoms(200_000_000), pending: atoms(10_000_000), fixed: atoms(10_000), margin: atoms(100_000), lossBps: bps, limit: bps,
});

const IDS = [BLEND, DEFINDEX, SPECTRA];
function build(w: World): Request {
  const f = fees(w.feeBps, w.feeBps);
  return request({
    mandate: mandate(Object.fromEntries(IDS.map((id, i) => [id, w.caps[i]!])),
      { minLiquidBps: w.minLiquid, maxAction: w.maxAction, maxPeriodSpend: w.period }),
    state: vaultState({
      idle: w.idle, pendingExitClaims: w.pending,
      positions: IDS.flatMap((pool, i) => (w.held[i]! > 0n ? [{ pool, value: w.held[i]! }] : [])),
    }),
    instruments: [blend(w.rates[0]!, f), defindex(w.rates[1]!, f), spectra(w.rates[2]!, NOW + HORIZON)],
    constraints: constraints({
      stepBps: 2_000, budgetRemaining: w.budget, fixedFeeAtoms: w.fixed, safetyMarginAtoms: w.margin,
      maxScenarioLossBps: w.limit,
      scenarios: [{ id: "depeg", type: "DEPEG", entity: { kind: "ASSET_ISSUER", id: ISSUER }, lossBps: w.lossBps }],
    }),
  });
}

/** Re-checks the chosen move from the request alone, without the optimiser's own bookkeeping. */
function violations(r: Request, chosen: Candidate, reason: string): string[] {
  const p = r.mandate.params;
  const held = new Map(r.state.positions.map((x) => [x.pool, x.value]));
  const enters = chosen.legs.filter((l) => l.action === "SUPPLY" || l.action === "ENTER");
  const deployed = enters.reduce((a, l) => a + l.amount, 0n);
  const out: string[] = [];
  if (chosen.legs.some((l) => l.amount <= 0n || l.amount > p.maxAction)) out.push("action");
  if (deployed > p.maxPeriodSpend || deployed > r.constraints.budgetRemaining) out.push("cap");
  const nav = r.state.idle + [...held.values()].reduce((a, b) => a + b, 0n) - chosen.switchingCost;
  if (enters.length > 0) {
    if (chosen.idleAfter * 10_000n < nav * BigInt(p.minLiquidBps) + r.state.pendingExitClaims * 10_000n) out.push("liquid");
    const look = concentration(buildGraph(r.exposures), chosen.allocation.map((a) => ({ node: a.pool, value: a.target })));
    for (const rule of p.pools) {
      const kind = REPORTS.find((e) => e.node === rule.pool)!.kind;
      if ((look.byEntity.get(`${kind}:${rule.pool}`) ?? 0n) * 10_000n > nav * BigInt(rule.maxExposureBps)) out.push("exposure");
    }
    if (chosen.stress.some((s) => s.breaches.length > 0)) out.push("stress");
    if (reason !== "BENEFIT_EXCEEDS_SWITCHING_COST_AND_MARGIN") out.push("reason");
    if (chosen.netBenefit <= chosen.switchingCost + r.constraints.safetyMarginAtoms) out.push("no-trade");
  }
  return out;
}

describe("properties", () => {
  it("never chooses a move that violates a constraint, and its first leg always passes the kernel", () => {
    const seen: Record<string, number> = {};
    fc.assert(fc.property(world, (w) => {
      const r = build(w);
      const plan = optimise(r);
      expect(violations(r, plan.chosen, plan.reason)).toEqual([]);
      const leg = plan.chosen.legs[0];
      const kind = leg?.action ?? "HOLD";
      seen[kind] = (seen[kind] ?? 0) + 1;
      if (leg) {
        const root: Lease = {
          id: 1n, parent: null, depth: 0, holder: AGENT, mandateHash: hex("3"), epoch: 1, actions: 255, pools: IDS,
          maxAction: w.maxAction, budget: w.budget, reserved: 0n, spent: 0n, expiresAt: 4_000n, revoked: false,
        };
        const agentMandate = { ...r.mandate, params: { ...r.mandate.params, agentBudget: 10n ** 12n } };
        const kernelPlan = toKernelPlan(plan, r, { agent: AGENT, leaseId: 1n, nonce: hex("7"), deadline: 1_500n, minEffect: (leg.amount * 9_800n + 9_999n) / 10_000n });
        expect(evaluate(kernelPlan, agentMandate, r.state, [root], r.snapshot, { time: r.now, ledger: 500 }).verdict).toBe("ALLOW");
      }
    }), RUNS);
    // Guards against a property that passes only because nothing ever moves.
    for (const kind of ["HOLD", "SUPPLY", "WITHDRAW", "ENTER", "EXIT"]) expect(seen[kind] ?? 0, JSON.stringify(seen)).toBeGreaterThan(0);
  });

  it("gives byte-identical input and output however the inputs are ordered", () => {
    const shuffle = <T>(items: readonly T[], keys: readonly number[]): T[] =>
      items.map((item, i) => [keys[i % keys.length]! + i / 1000, item] as const).sort((a, b) => a[0] - b[0]).map(([, item]) => item);
    fc.assert(fc.property(world, fc.array(fc.integer({ min: 0, max: 100 }), { minLength: 7, maxLength: 7 }), (w, k) => {
      const r = build(w);
      const shuffled: Request = {
        ...r,
        mandate: { ...r.mandate, params: { ...r.mandate.params, pools: shuffle(r.mandate.params.pools, k) } },
        state: { ...r.state, positions: shuffle(r.state.positions, k) },
        snapshot: { ...r.snapshot, pools: shuffle(r.snapshot.pools, k) },
        instruments: shuffle(r.instruments, k),
        exposures: shuffle(r.exposures, k).map((e) => ({ ...e, dependencies: shuffle(e.dependencies, k) })),
        constraints: { ...r.constraints, allowedVenues: shuffle(r.constraints.allowedVenues, k) },
      };
      expect(serializeRequest(shuffled)).toBe(serializeRequest(r));
      expect(optimise(shuffled)).toEqual(optimise(r));
    }), RUNS);
  });

  it("more cost never makes a trade more attractive", () => {
    const extra = fc.record({ fixed: atoms(1_000_000), margin: atoms(1_000_000), fee: fc.integer({ min: 0, max: 300 }) });
    fc.assert(fc.property(world, extra, (w, more) => {
      // From cash only, so every fee raised is a cost of the trade itself.
      const cash = { ...w, held: [0n, 0n, 0n] };
      const cheap = build(cash);
      const dear = build({ ...cash, fixed: w.fixed + more.fixed, margin: w.margin + more.margin, feeBps: w.feeBps + more.fee });
      const before = optimise(cheap);
      const after = optimise(dear);
      expect(after.chosen.score <= before.chosen.score).toBe(true);
      if (before.decision === "HOLD" && more.fee === 0) expect(after.decision).toBe("HOLD");
      const scores = new Map(before.ranked.map((c) => [JSON.stringify(c.allocation.map((a) => String(a.target))), c.score]));
      for (const c of after.ranked) {
        const was = scores.get(JSON.stringify(c.allocation.map((a) => String(a.target))));
        if (was !== undefined) expect(c.score <= was).toBe(true);
      }
    }), RUNS);
  });
});
