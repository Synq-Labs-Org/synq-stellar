import { I128_MAX } from "@sync-stellar/domain";
import { RateQuoteSchema } from "@sync-stellar/intelligence";
import type { ActiveMandate, DecisionSnapshot, VaultState } from "@sync-stellar/kernel";
import { DEPENDENCY_KINDS, NODE_KINDS, type Entity, type ExposureReport } from "@sync-stellar/risk-graph";
import { z } from "zod";

export const SOLVER_VERSION = "optimizer-v2";

export const VENUE_KINDS = ["BLEND", "DEFINDEX", "SPECTRA_PT", "SPOT"] as const;
export type VenueKind = (typeof VENUE_KINDS)[number];

export const EVIDENCE_LEVELS = ["LOCAL_UNIT", "LOCAL_UPSTREAM", "TESTNET_READ", "TESTNET_LIVE"] as const;

const atoms = z.bigint().min(0n).max(I128_MAX);
const bps = z.number().int().min(0).max(10_000);
const name = z.string().min(1).max(200);
const entity = z.strictObject({ kind: z.enum([...NODE_KINDS, ...DEPENDENCY_KINDS]), id: name });

export const InstrumentSchema = z.strictObject({
  /** The mandate's PoolRule address: a Blend pool or a Sync venue contract. */
  id: name,
  venue: z.enum(VENUE_KINDS),
  /** Fees inside the quote are the entry, exit and performance costs used here. */
  quote: RateQuoteSchema,
  /** Serviceable exit in base atoms, from the venue's max_exit or the pool's free liquidity. */
  maxExitAtoms: atoms,
  /** The weakest evidence behind this instrument's numbers. */
  evidence: z.enum(EVIDENCE_LEVELS),
});
export type Instrument = z.infer<typeof InstrumentSchema>;

const scenarioId = { id: name };
/** Every size here is an assumption chosen by whoever writes the constraints. None is a forecast. */
export const ScenarioSchema = z.discriminatedUnion("type", [
  /** Only `serviceableBps` of each instrument's serviceable exit remains. */
  z.strictObject({ ...scenarioId, type: z.literal("STRESSED_LIQUIDITY"), serviceableBps: bps }),
  /** Variable rates fall by `fallBps` of their observed level. */
  z.strictObject({ ...scenarioId, type: z.literal("RATE_FALL"), fallBps: bps }),
  /** Everything depending on `entity` loses `lossBps` of its value against the base asset. */
  z.strictObject({ ...scenarioId, type: z.literal("DEPEG"), entity, lossBps: bps }),
  z.strictObject({ ...scenarioId, type: z.literal("CORRELATED_LOSS"), entity, lossBps: bps }),
  /** Entry, exit and network fees are multiplied by `multiplierBps` / 10000. */
  z.strictObject({ ...scenarioId, type: z.literal("FEE_RISE"), multiplierBps: z.number().int().min(10_000).max(10_000_000) }),
]);
export type Scenario = z.infer<typeof ScenarioSchema>;

export const ConstraintsSchema = z.strictObject({
  horizonSecs: z.bigint().positive().max(100n * 31_536_000n),
  allowedVenues: z.array(z.enum(VENUE_KINDS)),
  /** Headroom left on the lease that would act. */
  budgetRemaining: atoms,
  /** Allocation grid as a share of NAV. */
  stepBps: z.number().int().min(100).max(10_000),
  /** Network cost of one action, converted to base atoms by the caller. */
  fixedFeeAtoms: atoms,
  safetyMarginAtoms: atoms,
  /** Look-through caps the mandate encoding does not carry. Planner only; no contract enforces them. */
  dependencyCaps: z.array(z.strictObject({ entity, maxBps: bps })),
  /** Largest fall in NAV accepted in any scenario. */
  maxScenarioLossBps: bps,
  /** Share of NAV that must stay reachable under STRESSED_LIQUIDITY. */
  minServiceableBps: bps,
  scenarios: z.array(ScenarioSchema).max(32),
  /** Rank penalty on expected yield, by evidence level. */
  evidencePenaltyBps: z.strictObject({ LOCAL_UNIT: bps, LOCAL_UPSTREAM: bps, TESTNET_READ: bps, TESTNET_LIVE: bps }),
  /** Further rank penalty on yield that is not locked in, so it is not read as equal to a fixed one. */
  variablePenaltyBps: bps,
});
export type Constraints = z.infer<typeof ConstraintsSchema>;

export const ExposureReportSchema = z.strictObject({
  node: name,
  kind: z.enum(NODE_KINDS),
  dependencies: z.array(z.strictObject({ kind: z.enum(DEPENDENCY_KINDS), id: name })),
  underlying: z.array(z.strictObject({ node: name, shareBps: bps })).nullable(),
});

/** Mandate, state and snapshot are the kernel's own types, so the kernel checks exactly what was planned on. */
export interface Request {
  readonly mandate: ActiveMandate;
  readonly state: VaultState;
  readonly snapshot: DecisionSnapshot;
  readonly now: bigint;
  readonly instruments: readonly Instrument[];
  readonly exposures: readonly ExposureReport[];
  readonly constraints: Constraints;
}

export interface Leg {
  readonly action: "SUPPLY" | "WITHDRAW" | "ENTER" | "EXIT";
  readonly pool: string;
  /** Base atoms. */
  readonly amount: bigint;
}

export interface Candidate {
  /** Target base value per instrument, in instrument id order. */
  readonly allocation: readonly { readonly pool: string; readonly target: bigint }[];
  /** Exits first, so reserve is raised before anything is deployed. Empty means hold. */
  readonly legs: readonly Leg[];
  readonly idleAfter: bigint;
  /** Estimates over the horizon, kept apart because one is locked to maturity and the other is not. */
  readonly fixedYield: bigint;
  readonly variableYield: bigint;
  /** Change against holding in (yield minus exit cost at the horizon). */
  readonly netBenefit: bigint;
  /** Entry, exit-now and network fees of the legs. */
  readonly switchingCost: bigint;
  /** Change against holding in the evidence and variable-rate penalties. */
  readonly rankPenalty: bigint;
  /** netBenefit - switchingCost - rankPenalty. Holding scores 0. */
  readonly score: bigint;
  /** Largest look-through exposure per entity after the move, base atoms. */
  readonly exposures: readonly { readonly entity: Entity; readonly value: bigint }[];
  readonly unknownExposure: bigint;
  readonly stress: readonly { readonly scenario: string; readonly loss: bigint; readonly breaches: readonly string[] }[];
  /** Why it cannot be chosen; empty means feasible and worth its cost. */
  readonly reasons: readonly string[];
}

export interface InstrumentReport {
  readonly pool: string;
  readonly venue: VenueKind;
  readonly yieldKind: "FIXED_TO_MATURITY" | "VARIABLE_OBSERVED" | "NONE";
  /** Organic return over the horizon after performance fee, WAD; null when it could not be quoted. */
  readonly netWad: bigint | null;
  /** Why no new money may go in; empty means it may. */
  readonly refusals: readonly string[];
  /** true when its present value is left as it is in every candidate. */
  readonly pinned: boolean;
}

export interface Plan {
  readonly solverVersion: typeof SOLVER_VERSION;
  readonly inputHash: string;
  readonly snapshotHash: string;
  readonly decision: "MOVE" | "HOLD";
  readonly reason: string;
  readonly chosen: Candidate;
  readonly hold: Candidate;
  /** Feasible candidates, best first, holding included. */
  readonly ranked: readonly Candidate[];
  /** The highest-scoring candidates that were refused, with why. */
  readonly rejected: readonly Candidate[];
  readonly instruments: readonly InstrumentReport[];
  readonly candidatesEvaluated: number;
  readonly assumptions: readonly string[];
}
