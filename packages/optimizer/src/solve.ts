/**
 * Enumerates allocations on an integer grid and keeps those that satisfy every hard constraint. BigInt only.
 * It proposes; it grants nothing. The kernel and the vault contract check whatever is taken from here.
 */
import { Refusal } from "@sync-stellar/domain";
import { netReturn, WAD } from "@sync-stellar/intelligence";
import { canonical, contentHash } from "@sync-stellar/kernel";
import { buildGraph, concentration, entityKey, exposureOf, type Entity, type RiskGraph } from "@sync-stellar/risk-graph";
import { z } from "zod";
import {
  ConstraintsSchema, ExposureReportSchema, InstrumentSchema, SOLVER_VERSION, type Candidate, type Constraints,
  type Instrument, type InstrumentReport, type Leg, type Plan, type Request,
} from "./types.ts";

const BPS = 10_000n;
export const MAX_CANDIDATES = 200_000;
const SHOWN = 10;

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const cmp = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);
const sum = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n);
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const ceilBps = (v: bigint, b: bigint): bigint => (v * b + BPS - 1n) / BPS;
const sortedBy = <T>(items: readonly T[], key: (item: T) => string): T[] => [...items].sort((a, b) => byText(key(a), key(b)));

/** The request in one fixed order, so that neither the hash nor the result depends on how inputs were listed. */
export function normalise(request: Request): Request {
  const parsed = z.strictObject({
    instruments: z.array(InstrumentSchema), exposures: z.array(ExposureReportSchema), constraints: ConstraintsSchema,
    now: z.bigint().min(0n),
  }).safeParse({
    instruments: request.instruments, exposures: request.exposures, constraints: request.constraints, now: request.now,
  });
  if (!parsed.success) throw new Refusal("OPTIMIZER_INPUT_INVALID", { field: parsed.error.issues[0]?.path.join(".") ?? "" });
  const { instruments, exposures, constraints: c } = parsed.data;
  if (new Set(instruments.map((i) => i.id)).size !== instruments.length) throw new Refusal("OPTIMIZER_INPUT_INVALID", { field: "instruments" });
  if (new Set(c.scenarios.map((s) => s.id)).size !== c.scenarios.length) throw new Refusal("OPTIMIZER_INPUT_INVALID", { field: "scenarios" });

  const { mandate, state, snapshot, now } = request;
  return {
    now,
    mandate: {
      ...mandate,
      params: {
        ...mandate.params,
        members: [...mandate.params.members].sort(byText),
        pools: sortedBy(mandate.params.pools, (p) => canonical(p)),
      },
    },
    state: {
      ...state,
      positions: sortedBy(state.positions, (p) => canonical(p)),
      usedNonces: [...state.usedNonces].sort(byText),
      outstanding: sortedBy(state.outstanding, (o) => canonical(o)),
    },
    snapshot: { ...snapshot, pools: sortedBy(snapshot.pools, (p) => canonical(p)) },
    instruments: sortedBy(instruments, (i) => i.id),
    exposures: sortedBy(exposures, (e) => e.node).map((e) => ({
      ...e,
      dependencies: sortedBy(e.dependencies, entityKey),
      underlying: e.underlying === null ? null : sortedBy(e.underlying, (u) => u.node),
    })),
    constraints: {
      ...c,
      allowedVenues: [...new Set(c.allowedVenues)].sort(byText),
      dependencyCaps: sortedBy(c.dependencyCaps, (d) => canonical(d)),
      scenarios: sortedBy(c.scenarios, (s) => s.id),
    },
  };
}

interface Slot {
  readonly instrument: Instrument;
  readonly report: InstrumentReport;
  readonly current: bigint;
  readonly entryBps: bigint;
  readonly exitBps: bigint;
}

function slotFor(instrument: Instrument, request: Request): Slot {
  const { mandate, state, snapshot, constraints: c, now } = request;
  const { id, quote, venue } = instrument;
  const refusals: string[] = [];
  const rule = mandate.params.pools.find((p) => p.pool === id);
  if (!rule) refusals.push("POOL_NOT_ALLOWED");
  const seen = snapshot.pools.filter((p) => p.pool === id);
  const wrongCode = rule !== undefined && (seen.length === 0 || seen.some((p) => p.wasmHash !== rule.wasmHash));
  if (wrongCode) refusals.push("POOL_WASM_MISMATCH");
  const isVenue = venue !== "BLEND";
  const wrongKind = isVenue ? seen.length === 0 || seen.some((p) => p.kind !== "VENUE") : seen.some((p) => p.kind === "VENUE");
  if (wrongKind) refusals.push("ACTION_KIND_MISMATCH");
  if (seen.some((p) => (isVenue ? p.open === false : p.open !== true))) refusals.push("POOL_NOT_OPEN");
  // The vault reverts a venue trade that costs more than the oracle deviation bound.
  const bound = mandate.params.oracleMaxDevBps;
  const costlyExit = isVenue && (quote.fees?.exitBps ?? 0) > bound;
  if (costlyExit || (isVenue && (quote.fees?.entryBps ?? 0) > bound)) refusals.push("COST_ABOVE_DEVIATION_BOUND");
  if (!c.allowedVenues.includes(venue)) refusals.push("VENUE_NOT_ALLOWED");
  if (quote.type === "FIXED_MATURITY" && quote.maturity !== undefined && quote.maturity > now + c.horizonSecs) {
    refusals.push("MATURITY_BEYOND_HORIZON");
  }
  // A spot token has no yield. Any other figure would be a price forecast.
  if (venue === "SPOT" && !(quote.type === "APY" && quote.rateWad === 0n && !quote.incentiveAprWad)) {
    refusals.push("SPOT_RETURN_NOT_ALLOWED");
  }

  let netWad: bigint | null = null;
  try {
    // Entry and exit fees are charged per leg below; only the performance fee belongs to the yield.
    const fees = quote.fees && { ...quote.fees, entryBps: 0, exitBps: 0 };
    netWad = netReturn({ ...quote, ...(fees ? { fees } : {}) }, { holdingSecs: c.horizonSecs, now }).netWad;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    if (!refusals.includes("MATURITY_BEYOND_HORIZON")) refusals.push(error.code);
  }

  const current = sum(state.positions.filter((p) => p.pool === id).map((p) => p.value));
  return {
    instrument,
    current,
    entryBps: BigInt(quote.fees?.entryBps ?? 0),
    exitBps: BigInt(quote.fees?.exitBps ?? 0),
    report: {
      pool: id, venue,
      yieldKind: venue === "SPOT" ? "NONE" : quote.type === "FIXED_MATURITY" ? "FIXED_TO_MATURITY" : "VARIABLE_OBSERVED",
      netWad, refusals: refusals.sort(byText),
      // Without a usable quote there is nothing to compare; without an approved, matching contract no exit would pass.
      pinned: current > 0n && (netWad === null || !rule || wrongCode || wrongKind || costlyExit),
    },
  };
}

interface Context {
  readonly request: Request;
  readonly c: Constraints;
  readonly graph: RiskGraph;
  readonly slots: readonly Slot[];
  /** Positions in pools with no instrument: they stay put and still count. */
  readonly others: readonly { readonly node: string; readonly value: bigint }[];
  readonly nav: bigint;
  readonly idle: bigint;
  /** entity key to the cap that applies, in bps of NAV. */
  readonly caps: ReadonlyMap<string, bigint>;
}

/** Every limit that is broken by a given set of values, as name to amount over the limit. */
function excesses(x: Context, targets: readonly bigint[], idle: bigint, nav: bigint): Map<string, bigint> {
  const over = new Map<string, bigint>();
  const add = (key: string, amount: bigint): void => { if (amount > 0n) over.set(key, amount); };
  const p = x.request.mandate.params;
  add("MIN_LIQUIDITY", ceilBps(nav, BigInt(p.minLiquidBps)) + x.request.state.pendingExitClaims - idle);
  const holdings = [...x.others, ...x.slots.map((s, i) => ({ node: s.instrument.id, value: targets[i]! }))];
  const { byEntity } = concentration(x.graph, holdings);
  for (const [key, maxBps] of x.caps) add(`EXPOSURE_LIMIT ${key}`, (byEntity.get(key) ?? 0n) - (nav * maxBps) / BPS);
  return over;
}

interface Stress { readonly scenario: string; readonly loss: bigint; readonly breaches: string[] }

function stress(x: Context, targets: readonly bigint[], idle: bigint, yields: readonly bigint[], fees: {
  switching: bigint; terminal: bigint;
}): Stress[] {
  const { c, slots, nav } = x;
  const limit = (nav * BigInt(c.maxScenarioLossBps)) / BPS;
  return c.scenarios.map((s) => {
    const breaches: string[] = [];
    let loss = 0n;
    if (s.type === "STRESSED_LIQUIDITY") {
      const reachable = idle + sum(slots.map((slot, i) =>
        min(targets[i]!, (slot.instrument.maxExitAtoms * BigInt(s.serviceableBps)) / BPS)));
      if (reachable < ceilBps(nav, BigInt(c.minServiceableBps)) + x.request.state.pendingExitClaims) {
        breaches.push("SERVICEABLE_LIQUIDITY");
      }
    } else if (s.type === "DEPEG" || s.type === "CORRELATED_LOSS") {
      const key = entityKey(s.entity);
      const hit = (node: string, value: bigint): bigint =>
        ceilBps(ceilBps(value, exposureOf(x.graph, node).fractions.get(key) ?? 0n), BigInt(s.lossBps));
      const after = slots.map((slot, i) => targets[i]! - hit(slot.instrument.id, targets[i]!));
      loss = sum(targets) - sum(after) + sum(x.others.map((o) => hit(o.node, o.value)));
      const fallen = excesses(x, after, idle, nav - loss - fees.switching);
      breaches.push(...fallen.keys());
    } else {
      // Outcome at the horizon: yield earned, less every fee, under the changed rate or fee level.
      const fall = s.type === "RATE_FALL" ? BigInt(s.fallBps) : 0n;
      const multiplier = s.type === "FEE_RISE" ? BigInt(s.multiplierBps) : BPS;
      const earned = sum(yields.map((y, i) =>
        slots[i]!.report.yieldKind === "VARIABLE_OBSERVED" && y > 0n ? y - ceilBps(y, fall) : y));
      const outcome = earned - ceilBps(fees.switching + fees.terminal, multiplier);
      loss = outcome < 0n ? -outcome : 0n;
    }
    if (loss > limit) breaches.push("SCENARIO_LOSS");
    return { scenario: s.id, loss, breaches: breaches.sort(byText) };
  });
}

interface Priced { readonly yields: bigint[]; readonly terminal: bigint; readonly penalty: bigint }

/** Yield, exit cost at the horizon and rank penalty of an allocation. */
function price(x: Context, targets: readonly bigint[]): Priced {
  const yields: bigint[] = [];
  let terminal = 0n;
  let penalty = 0n;
  x.slots.forEach((slot, i) => {
    const target = targets[i]!;
    const scaled = target * (slot.report.netWad ?? 0n);
    const earned = scaled < 0n ? -((-scaled + WAD - 1n) / WAD) : scaled / WAD;
    yields.push(earned);
    terminal += ceilBps(target, slot.exitBps);
    let rate = BigInt(x.c.evidencePenaltyBps[slot.instrument.evidence]);
    if (slot.report.yieldKind === "VARIABLE_OBSERVED") rate += BigInt(x.c.variablePenaltyBps);
    if (earned > 0n) penalty += ceilBps(earned, min(rate, BPS));
  });
  return { yields, terminal, penalty };
}

interface Evaluated { readonly candidate: Candidate; readonly moved: bigint; readonly excess: bigint; readonly key: string }

function assess(x: Context, targets: readonly bigint[], hold: Priced, holdExcess: ReadonlyMap<string, bigint>): Evaluated {
  const { c, slots, request } = x;
  const p = request.mandate.params;
  const reasons = new Set<string>();
  const exits: Leg[] = [];
  const enters: Leg[] = [];
  let entryFees = 0n;
  let exitFees = 0n;
  let idle = x.idle;
  let deployed = 0n;
  slots.forEach((slot, i) => {
    const delta = targets[i]! - slot.current;
    if (delta === 0n) return;
    const amount = delta > 0n ? delta : -delta;
    const blend = slot.instrument.venue === "BLEND";
    if (amount > p.maxAction) reasons.add("ACTION_LIMIT_EXCEEDED");
    if (delta > 0n) {
      for (const refusal of slot.report.refusals) reasons.add(refusal);
      // Money must be able to come back out.
      if (targets[i]! > slot.instrument.maxExitAtoms) reasons.add("EXIT_NOT_SERVICEABLE");
      enters.push({ action: blend ? "SUPPLY" : "ENTER", pool: slot.instrument.id, amount });
      entryFees += ceilBps(amount, slot.entryBps);
      deployed += amount;
      idle -= amount;
    } else {
      if (amount > slot.instrument.maxExitAtoms) reasons.add("EXIT_NOT_SERVICEABLE");
      exits.push({ action: blend ? "WITHDRAW" : "EXIT", pool: slot.instrument.id, amount });
      // Split exactly from the cost of exiting the present value, so no fee is counted twice or rounded away.
      const fee = ceilBps(slot.current, slot.exitBps) - ceilBps(targets[i]!, slot.exitBps);
      exitFees += fee;
      idle += amount;
    }
  });
  const legs = [...exits, ...enters];
  const fixed = BigInt(legs.length) * c.fixedFeeAtoms;
  const switching = entryFees + exitFees + fixed;
  // Fees are taken out of what is left, so limits are checked against the smaller figures.
  const idleAfter = idle - exitFees - fixed;
  const navAfter = x.nav - switching;

  if (idle < 0n) reasons.add("INSUFFICIENT_IDLE");
  const { state } = request;
  if (deployed > 0n && state.periodSpent + deployed > p.maxPeriodSpend) reasons.add("PERIOD_LIMIT_EXCEEDED");
  if (deployed > c.budgetRemaining) reasons.add("LEASE_BUDGET_EXCEEDED");

  const over = excesses(x, targets, idleAfter, navAfter);
  if (legs.length > 0) {
    for (const [key, amount] of over) {
      // Getting out may leave an old breach in place, never a new or larger one. Putting money in may leave none.
      if (enters.length > 0 || amount > (holdExcess.get(key) ?? 0n)) reasons.add(key);
    }
  }

  const holdings = [...x.others, ...slots.map((s, i) => ({ node: s.instrument.id, value: targets[i]! }))];
  const look = concentration(x.graph, holdings);
  for (const [i, slot] of slots.entries()) {
    if (targets[i]! > slot.current && exposureOf(x.graph, slot.instrument.id).unknownBps > 0n) reasons.add("UNKNOWN_DEPENDENCY");
  }
  // With a cap in force, an unread part of some other holding could belong to the capped entity.
  if (enters.length > 0 && c.dependencyCaps.length > 0 && look.unknown > 0n) reasons.add("UNKNOWN_DEPENDENCY");

  const { yields, terminal, penalty } = price(x, targets);
  const results = stress(x, targets, idleAfter, yields, { switching, terminal });
  if (enters.length > 0) {
    for (const r of results) for (const breach of r.breaches) reasons.add(`STRESS ${r.scenario} ${breach}`);
  }

  const netBenefit = sum(yields) - terminal - (sum(hold.yields) - hold.terminal);
  const rankPenalty = penalty - hold.penalty;
  const excess = sum([...over.values()]);
  const reduces = excess < sum([...holdExcess.values()]) && enters.length === 0;
  if (legs.length > 0 && !reduces) {
    if (netBenefit <= switching + c.safetyMarginAtoms) reasons.add("BELOW_SWITCHING_COST");
    if (netBenefit - switching - rankPenalty <= 0n) reasons.add("BELOW_RANK_PENALTY");
  }

  const fixedYield = sum(yields.filter((_, i) => slots[i]!.report.yieldKind === "FIXED_TO_MATURITY"));
  const entities = [...look.byEntity].map(([key, value]) => {
    const cut = key.indexOf(":");
    return { entity: { kind: key.slice(0, cut) as Entity["kind"], id: key.slice(cut + 1) }, value };
  });
  const candidate: Candidate = {
    allocation: slots.map((s, i) => ({ pool: s.instrument.id, target: targets[i]! })),
    legs, idleAfter, fixedYield, variableYield: sum(yields) - fixedYield, netBenefit, switchingCost: switching, rankPenalty,
    score: netBenefit - switching - rankPenalty,
    exposures: entities, unknownExposure: look.unknown, stress: results, reasons: [...reasons].sort(byText),
  };
  return { candidate, excess, moved: sum(legs.map((l) => l.amount)), key: targets.join(",") };
}

/** Best first: score, then cheaper to reach, then less moved, then the allocation text. Total, so ties never vary. */
function better(a: Evaluated, b: Evaluated): number {
  return cmp(b.candidate.score, a.candidate.score) || cmp(a.candidate.switchingCost, b.candidate.switchingCost)
    || cmp(a.moved, b.moved) || byText(a.key, b.key);
}

function keep(list: Evaluated[], item: Evaluated, order: (a: Evaluated, b: Evaluated) => number): void {
  if (list.length === SHOWN && order(item, list[SHOWN - 1]!) >= 0) return;
  list.push(item);
  list.sort(order);
  if (list.length > SHOWN) list.pop();
}

/** Reasons that stop every move before any candidate is looked at. */
function blocked(request: Request): string | null {
  const { mandate, state, snapshot, now } = request;
  const p = mandate.params;
  if (state.networkId !== p.networkId || snapshot.networkId !== p.networkId) return "NETWORK_MISMATCH";
  if (state.vault !== p.vault) return "VAULT_MISMATCH";
  if (mandate.paused) return "MANDATE_PAUSED";
  if (mandate.agentRevoked) return "AGENT_REVOKED";
  if (now >= p.expiresAt || now >= p.agentExpiresAt) return "MANDATE_EXPIRED";
  if (now >= snapshot.expiresAt) return "SNAPSHOT_EXPIRED";
  if (state.outstanding.length > 0) return "OUTSTANDING_ACTIONS";
  if (state.debt > 0n) return "DEBT_NOT_PLANNED";
  return null;
}

export function optimise(input: Request): Plan {
  const request = normalise(input);
  const { mandate, state, snapshot, now, constraints: c } = request;
  const p = mandate.params;
  const slots = request.instruments.map((i) => slotFor(i, request));
  const known = new Set(slots.map((s) => s.instrument.id));
  const others = state.positions.filter((x) => !known.has(x.pool)).map((x) => ({ node: x.pool, value: x.value }));
  const nav = state.idle + sum(state.positions.map((x) => x.value));
  const graph = buildGraph(request.exposures);

  const caps = new Map<string, bigint>();
  const cap = (key: string, maxBps: number): void => {
    const value = BigInt(maxBps);
    const had = caps.get(key);
    caps.set(key, had === undefined || value < had ? value : had);
  };
  // A rule names a contract; it applies to everything that reaches that contract, however deep.
  for (const rule of p.pools) {
    const kind = request.exposures.find((e) => e.node === rule.pool)?.kind ?? "POOL";
    cap(entityKey({ kind, id: rule.pool }), rule.maxExposureBps);
  }
  for (const d of c.dependencyCaps) cap(entityKey(d.entity), d.maxBps);
  const x: Context = { request, c, graph, slots, others, nav, idle: state.idle, caps };

  // Oracle health gates anything that adds risk, as in the kernel. Getting out stays possible.
  const { oracle } = snapshot;
  const oracleRefusal = oracle.maxAge !== p.oracleMaxAge || oracle.maxDevBps !== p.oracleMaxDevBps ? "ORACLE_LIMITS_MISMATCH"
    : oracle.code !== "OK" ? oracle.code
    : oracle.oldestFeedTime === null ? "MISSING_FEED"
    : now - oracle.oldestFeedTime > p.oracleMaxAge ? "STALE_ORACLE" : null;

  const current = slots.map((s) => s.current);
  const holdPriced = price(x, current);
  const holdExcess = excesses(x, current, state.idle, nav);
  const hold = assess(x, current, holdPriced, holdExcess);

  const stop = blocked(request);
  const step = BigInt(c.stepBps);
  const levels: bigint[] = [0n];
  for (let share = step; share <= BPS; share += step) levels.push((nav * share) / BPS);
  const options = slots.map((s) => {
    if (stop !== null || s.report.pinned) return [s.current];
    const all = new Set([...levels, s.current]);
    return [...all].filter((v) => v <= s.current || s.report.refusals.length === 0).sort(cmp);
  });

  const feasible: Evaluated[] = [];
  const rejected: Evaluated[] = [];
  let best: Evaluated | null = null;
  let remedy: Evaluated | null = null;
  const remedyOrder = (a: Evaluated, b: Evaluated): number => cmp(a.excess, b.excess) || better(a, b);
  let evaluated = 0;
  const holdExcessTotal = sum([...holdExcess.values()]);
  const targets: bigint[] = [];
  const room = nav > 0n ? nav : 0n;

  const walk = (i: number, allocated: bigint): void => {
    if (i === slots.length) {
      if (++evaluated > MAX_CANDIDATES) throw new Refusal("SEARCH_SPACE_TOO_LARGE");
      const isHold = targets.every((t, j) => t === current[j]);
      const item = isHold ? hold : assess(x, targets, holdPriced, holdExcess);
      const { candidate } = item;
      if (oracleRefusal !== null && candidate.legs.some((l) => l.action === "SUPPLY" || l.action === "ENTER")) {
        keep(rejected, { ...item, candidate: { ...candidate, reasons: [...candidate.reasons, oracleRefusal].sort(byText) } }, better);
      } else if (!isHold && candidate.reasons.length > 0) {
        keep(rejected, item, better);
      } else {
        keep(feasible, item, better);
        if (!isHold) {
          if (best === null || better(item, best) < 0) best = item;
          if (item.excess < holdExcessTotal && candidate.legs.every((l) => l.action === "WITHDRAW" || l.action === "EXIT")
            && (remedy === null || remedyOrder(item, remedy) < 0)) remedy = item;
        }
      }
      return;
    }
    for (const value of options[i]!) {
      // Pinned and current values may already exceed the grid's total; only new allocations are bounded by NAV.
      if (value !== current[i] && allocated + value > room) continue;
      targets[i] = value;
      walk(i + 1, allocated + value);
    }
  };
  walk(0, sum(others.map((o) => o.value)));

  // `walk` assigns these; the casts undo TypeScript's narrowing to null.
  const bestMove = best as Evaluated | null;
  const bestRemedy = remedy as Evaluated | null;
  const chosen = bestRemedy ?? (bestMove !== null && bestMove.candidate.score > 0n ? bestMove : hold);
  const reason = stop
    ?? (bestRemedy !== null ? "REDUCES_EXISTING_BREACH"
      : chosen !== hold ? "BENEFIT_EXCEEDS_SWITCHING_COST_AND_MARGIN" : "NO_CHANGE_WORTH_ITS_COST");

  return {
    solverVersion: SOLVER_VERSION,
    inputHash: contentHash({ solverVersion: SOLVER_VERSION, ...request }),
    snapshotHash: snapshot.hash,
    decision: chosen === hold ? "HOLD" : "MOVE",
    reason,
    chosen: chosen.candidate,
    hold: { ...hold.candidate, reasons: [...holdExcess.keys()].sort(byText) },
    ranked: feasible.map((f) => (f === hold ? { ...f.candidate, reasons: [...holdExcess.keys()].sort(byText) } : f.candidate)),
    rejected: rejected.map((r) => r.candidate),
    instruments: slots.map((s) => s.report),
    candidatesEvaluated: evaluated,
    assumptions: [
      "Yields are observed rates extended over the horizon. They are estimates, not forecasts or guarantees.",
      "A fixed yield holds only if the position is kept to maturity and the backing stays sound.",
      "Every scenario size, penalty, margin and fee figure in the constraints is an assumption, not a measurement.",
      "Incentives are left out. A move is several actions; each must be re-quoted and checked on its own.",
    ],
  };
}
