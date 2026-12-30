// LOCAL_UNIT: synthetic instruments and rates, never live.
import { evaluate, type Lease } from "@sync-stellar/kernel";
import { describe, expect, it } from "vitest";
import { optimise, toKernelPlan, type Candidate, type Plan, type Request, type Scenario } from "../src/index.ts";
import {
  AGENT, BLEND, DEFINDEX, ISSUER, NOW, ORACLE, SPECTRA, SPOT, apy, blend, constraints, defindex, fees, hex, instrument,
  mandate, request, spectra, vaultState, HORIZON, REPORTS,
} from "./fixtures.ts";

const target = (c: Candidate, pool: string) => c.allocation.find((a) => a.pool === pool)!.target;

/** The kernel's own verdict on the first leg. */
function kernelVerdict(plan: Plan, r: Request) {
  const amount = plan.chosen.legs[0]?.amount ?? 0n;
  // The mandate's deviation bound of 200 bps, rounded up.
  const leg = { agent: AGENT, leaseId: 1n, nonce: hex("7"), deadline: 1_500n, minEffect: (amount * 9_800n + 9_999n) / 10_000n };
  const root: Lease = {
    id: 1n, parent: null, depth: 0, holder: AGENT, mandateHash: hex("3"), epoch: 1, actions: 255,
    pools: r.mandate.params.pools.map((p) => p.pool), maxAction: r.mandate.params.maxAction,
    budget: r.constraints.budgetRemaining, reserved: 0n, spent: 0n, expiresAt: 4_000n, revoked: false,
  };
  return evaluate(toKernelPlan(plan, r, leg), r.mandate, r.state, [root], r.snapshot, { time: r.now, ledger: 500 });
}

describe("P11-T03 constraint solver", () => {
  it("does not select the highest nominal yield when it breaches exposure", () => {
    const r = request({ caps: { [BLEND]: 8_000, [DEFINDEX]: 2_000 }, instruments: [blend(500), defindex(2_000)] });
    const plan = optimise(r);
    expect(plan.decision).toBe("MOVE");
    expect(target(plan.chosen, DEFINDEX)).toBeLessThanOrEqual(20_000_000n);
    const greedy = plan.rejected.find((c) => target(c, DEFINDEX) > 20_000_000n)!;
    expect(greedy.netBenefit).toBeGreaterThan(plan.chosen.netBenefit);
    expect(greedy.reasons).toContain(`EXPOSURE_LIMIT WRAPPER:${DEFINDEX}`);
  });

  it("applies the pool cap to what DeFindex holds underneath (P09-T05 in the planner)", () => {
    const r = request({ caps: { [BLEND]: 5_000, [DEFINDEX]: 8_000 } });
    const plan = optimise(r);
    expect(target(plan.chosen, BLEND) + target(plan.chosen, DEFINDEX)).toBeLessThanOrEqual(50_000_000n);
    expect(plan.rejected.some((c) => c.reasons.includes(`EXPOSURE_LIMIT POOL:${BLEND}`))).toBe(true);
  });

  it.each([
    ["protocol", { kind: "PROTOCOL" as const, id: "blend" }],
    ["oracle", { kind: "ORACLE" as const, id: ORACLE }],
    ["asset issuer", { kind: "ASSET_ISSUER" as const, id: ISSUER }],
  ])("aggregates a %s cap across venues", (_, entity) => {
    const plan = optimise(request({ constraints: constraints({ dependencyCaps: [{ entity, maxBps: 3_000 }] }) }));
    expect(target(plan.chosen, BLEND) + target(plan.chosen, DEFINDEX)).toBeLessThanOrEqual(30_000_000n);
  });

  it("blocks a new position whose composition is unknown", () => {
    const exposures = REPORTS.map((e) => (e.node === DEFINDEX ? { ...e, underlying: null } : e));
    const plan = optimise(request({ exposures, instruments: [blend(500), defindex(2_000)] }));
    expect(target(plan.chosen, DEFINDEX)).toBe(0n);
    expect(plan.rejected.some((c) => c.reasons.includes("UNKNOWN_DEPENDENCY"))).toBe(true);
  });

  it("enforces reserve, action size, period cap, venue list and serviceable exit", () => {
    const over = (p: object, c = constraints()) => optimise(request({ mandate: mandate({ [BLEND]: 10_000 }, p), instruments: [blend()], constraints: c }));
    expect(target(over({ minLiquidBps: 4_000 }).chosen, BLEND)).toBeLessThanOrEqual(60_000_000n);
    expect(target(over({ maxAction: 30_000_000n }).chosen, BLEND)).toBe(30_000_000n);
    expect(target(over({ maxPeriodSpend: 20_000_000n }).chosen, BLEND)).toBe(20_000_000n);
    expect(over({}, constraints({ allowedVenues: [] })).decision).toBe("HOLD");
    const thin = optimise(request({ instruments: [blend(500, fees(), { maxExitAtoms: 25_000_000n })] }));
    expect(target(thin.chosen, BLEND)).toBe(20_000_000n);
  });

  it("does not compare a fixed maturity beyond the horizon, or a spot price guess", () => {
    const late = optimise(request({ instruments: [spectra(5_000, NOW + HORIZON + 1n)] }));
    expect(late.decision).toBe("HOLD");
    expect(late.instruments[0]!.refusals).toContain("MATURITY_BEYOND_HORIZON");
    const guess = optimise(request({ instruments: [instrument(SPOT, "SPOT", apy("spot", 5_000))] }));
    expect(guess.instruments[0]!.refusals).toContain("SPOT_RETURN_NOT_ALLOWED");
    expect(guess.decision).toBe("HOLD");
  });

  it("reports fixed and variable yield apart and discounts only the variable one in rank", () => {
    const plan = optimise(request({ instruments: [blend(600), spectra(600, NOW + HORIZON)] }));
    expect(plan.instruments.map((i) => i.yieldKind)).toEqual(["VARIABLE_OBSERVED", "FIXED_TO_MATURITY"]);
    expect(plan.chosen.fixedYield).toBeGreaterThan(plan.chosen.variableYield);
  });

  it("ranks weaker evidence lower by the declared penalty", () => {
    const plan = optimise(request({ instruments: [blend(500), defindex(520, fees(), { evidence: "LOCAL_UNIT" })] }));
    expect(target(plan.chosen, BLEND)).toBeGreaterThan(target(plan.chosen, DEFINDEX));
  });
});

describe("P11-T04 no-trade", () => {
  const at = (safetyMarginAtoms: bigint) => optimise(request({
    mandate: mandate({ [BLEND]: 8_000 }), instruments: [blend(500)], constraints: constraints({ safetyMarginAtoms }),
  }));

  it("holds when benefit equals switching cost plus margin, and moves one atom above", () => {
    const free = at(0n);
    const edge = free.chosen.netBenefit - free.chosen.switchingCost;
    expect(edge).toBeGreaterThan(0n);
    const equal = at(edge);
    expect(equal.decision).toBe("HOLD");
    expect(equal.rejected.some((c) => c.reasons.includes("BELOW_SWITCHING_COST"))).toBe(true);
    expect(at(edge - 1n).decision).toBe("MOVE");
  });

  it("holds a small improvement over a short horizon", () => {
    const r = request({
      state: vaultState({ idle: 20_000_000n, positions: [{ pool: BLEND, value: 80_000_000n }] }),
      instruments: [blend(500), defindex(700)], constraints: constraints({ horizonSecs: 86_400n * 7n }),
    });
    const plan = optimise(r);
    expect(plan.decision).toBe("HOLD");
    expect(plan.reason).toBe("NO_CHANGE_WORTH_ITS_COST");
  });
});

describe("P11-T05 scenario stress", () => {
  const scenarios: Record<string, Scenario> = {
    depeg: { id: "depeg", type: "DEPEG", entity: { kind: "ASSET_ISSUER", id: ISSUER }, lossBps: 3_000 },
    loss: { id: "loss", type: "CORRELATED_LOSS", entity: { kind: "PROTOCOL", id: "blend" }, lossBps: 3_000 },
  };
  const under = (s: Scenario, over = {}) => optimise(request({
    constraints: constraints({ scenarios: [s], maxScenarioLossBps: 900, ...over }),
  }));

  it.each(["depeg", "loss"])("limits a risk increase that a %s scenario would push past the mandate", (name) => {
    const calm = optimise(request());
    const plan = under(scenarios[name]!);
    const total = (p: Plan) => target(p.chosen, BLEND) + target(p.chosen, DEFINDEX);
    // Both venues sit on the same pool, so the loss applies to their sum: 30% of at most 30% of NAV.
    expect(total(plan)).toBeLessThanOrEqual(30_000_000n);
    expect(total(calm)).toBeGreaterThan(30_000_000n);
    expect(plan.rejected.some((c) => c.reasons.includes(`STRESS ${name} SCENARIO_LOSS`))).toBe(true);
  });

  it("rejects a risk increase that stressed liquidity makes unreachable", () => {
    const stressed: Scenario = { id: "liq", type: "STRESSED_LIQUIDITY", serviceableBps: 1_000 };
    const plan = optimise(request({
      instruments: [blend(500, fees(), { maxExitAtoms: 100_000_000n })],
      constraints: constraints({ scenarios: [stressed], minServiceableBps: 5_000 }),
    }));
    // idle + 10% of serviceable must reach half of NAV.
    expect(target(plan.chosen, BLEND)).toBe(50_000_000n);
    expect(plan.rejected.some((c) => c.reasons.includes("STRESS liq SERVICEABLE_LIQUIDITY"))).toBe(true);
  });

  it.each<Scenario>([
    { id: "rates", type: "RATE_FALL", fallBps: 10_000 },
    { id: "fees", type: "FEE_RISE", multiplierBps: 1_000_000 },
  ])("rejects a risk increase that $id turns into a loss beyond the limit", (s) => {
    const plan = under(s, { maxScenarioLossBps: 0 });
    expect(plan.decision).toBe("HOLD");
    expect(plan.rejected.some((c) => c.reasons.includes(`STRESS ${s.id} SCENARIO_LOSS`))).toBe(true);
  });

  it("never blocks getting out on a stress breach", () => {
    const plan = optimise(request({
      state: vaultState({ idle: 5_000_000n, positions: [{ pool: BLEND, value: 95_000_000n }] }),
      instruments: [blend()], constraints: constraints({ scenarios: [scenarios.loss!], maxScenarioLossBps: 100 }),
    }));
    expect(plan.reason).toBe("REDUCES_EXISTING_BREACH");
    expect(plan.chosen.legs.map((l) => l.action)).toEqual(["WITHDRAW"]);
    expect(plan.chosen.idleAfter).toBeGreaterThanOrEqual(10_000_000n);
  });
});

describe("holding and refusals", () => {
  const paused = { ...mandate({ [BLEND]: 8_000 }), paused: true };
  it.each<[string, Partial<Request>]>([
    ["MANDATE_PAUSED", { mandate: paused }],
    ["SNAPSHOT_EXPIRED", { now: 3_000n }],
    ["OUTSTANDING_ACTIONS", { state: vaultState({ outstanding: [{ nonce: hex("8"), leaseId: 1n, pool: BLEND, amount: 1n }] }) }],
    ["DEBT_NOT_PLANNED", { state: vaultState({ debt: 1n }) }],
  ])("holds on %s", (reason, over) => {
    const plan = optimise(request(over));
    expect(plan.decision).toBe("HOLD");
    expect(plan.reason).toBe(reason);
  });

  it("adds nothing under a bad oracle", () => {
    const r = request();
    const plan = optimise({ ...r, snapshot: { ...r.snapshot, oracle: { ...r.snapshot.oracle, code: "DEPEG_GUARD", oldestFeedTime: null } } });
    expect(plan.decision).toBe("HOLD");
    expect(plan.rejected.some((c) => c.reasons.includes("DEPEG_GUARD"))).toBe(true);
  });

  it("refuses floats and unknown fields", () => {
    expect(() => optimise(request({ constraints: { ...constraints(), stepBps: 1_000.5 } }))).toThrow("OPTIMIZER_INPUT_INVALID");
    expect(() => optimise(request({ instruments: [{ ...blend(), apyFloat: 0.05 } as never] }))).toThrow("OPTIMIZER_INPUT_INVALID");
  });

  it("grants nothing: every kind of first leg is judged by the kernel", () => {
    const r = request({ instruments: [blend()] });
    expect(kernelVerdict(optimise(r), r).verdict).toBe("ALLOW");
    const v = request({ instruments: [spectra(600)] });
    expect(optimise(v).chosen.legs[0]).toMatchObject({ action: "ENTER", pool: SPECTRA });
    expect(kernelVerdict(optimise(v), v).verdict).toBe("ALLOW");
    const out = request({
      state: vaultState({ idle: 5_000_000n, positions: [{ pool: DEFINDEX, value: 95_000_000n }] }), instruments: [defindex()],
    });
    expect(optimise(out).chosen.legs[0]).toMatchObject({ action: "EXIT", pool: DEFINDEX });
    expect(kernelVerdict(optimise(out), out).verdict).toBe("ALLOW");
  });

  it("moves nothing it could not execute: wrong kind, removed rule or a venue cost beyond the bound", () => {
    const r = request({ instruments: [defindex(2_000)] });
    const unmarked = { ...r, snapshot: { ...r.snapshot, pools: r.snapshot.pools.map(({ pool, wasmHash }) => ({ pool, wasmHash })) } };
    expect(optimise(unmarked).decision).toBe("HOLD");
    expect(optimise(unmarked).instruments[0]!.refusals).toContain("ACTION_KIND_MISMATCH");
    const held = vaultState({ idle: 0n, positions: [{ pool: DEFINDEX, value: 100_000_000n }] });
    const removed = optimise(request({ caps: { [BLEND]: 8_000 }, state: held, instruments: [blend(), defindex()] }));
    expect(removed.instruments[1]!.pinned).toBe(true);
    expect(removed.decision).toBe("HOLD");
    const dear = optimise(request({ instruments: [defindex(2_000, fees(201, 10))] }));
    expect(dear.instruments[0]!.refusals).toContain("COST_ABOVE_DEVIATION_BOUND");
    expect(dear.decision).toBe("HOLD");
  });
});
