import { I128_MAX, Refusal } from "@sync-stellar/domain";
import { z } from "zod";

/** u32 bit values from the authority contract. */
export const ACTION = {
  SUPPLY: 1, WITHDRAW: 2, SUPPLY_COLLATERAL: 4, WITHDRAW_COLLATERAL: 8, BORROW: 16, REPAY: 32,
  /** Base asset into a venue receipt and back; amounts are base atoms. docs/architecture/VENUES.md. */
  ENTER: 64, EXIT: 128,
} as const;
export type ActionName = keyof typeof ACTION;

/**
 * Actions that add risk: they consume lease budget and the period cap, need a usable price, and stop while a group is
 * quarantined. Mirrors `consumes_budget` in contracts/common.
 */
export const addsRisk = (action: ActionName): boolean =>
  action === "SUPPLY" || action === "SUPPLY_COLLATERAL" || action === "BORROW" || action === "ENTER";

export interface PoolRule { readonly pool: string; readonly wasmHash: string; readonly maxExposureBps: number }
export interface DebtRule { readonly asset: string; readonly maxDebt: bigint; readonly minHealthBps: number }

export interface MandateParams {
  readonly version: number; readonly groupId: string; readonly networkId: string; readonly vault: string;
  readonly authority: string; readonly asset: string; readonly members: readonly string[]; readonly pools: readonly PoolRule[];
  readonly debt: DebtRule | null; readonly minLiquidBps: number; readonly maxAction: bigint; readonly maxPeriodSpend: bigint;
  readonly periodSecs: bigint; readonly agentBudget: bigint; readonly agent: string; readonly agentExpiresAt: bigint;
  readonly oracleMaxAge: bigint; readonly oracleMaxDevBps: number; readonly approvalDeadline: bigint;
  readonly expiresAt: bigint; readonly termsHash: string;
}

/**
 * The off-chain terms members consented to through `params.termsHash` (packages/mandate `MandateTerms`). Trusted only
 * when they hash to it.
 */
export interface SignedTerms {
  readonly schema: 1; readonly objective: string; readonly horizonDays: number; readonly maxExitDays: number;
  readonly assets: readonly string[]; readonly protocols: readonly string[]; readonly sourceMessageIds: readonly string[];
}

export interface ActiveMandate {
  readonly params: MandateParams; readonly hash: string; readonly epoch: number;
  readonly paused: boolean; readonly agentRevoked: boolean;
  /** Needed only to enter a fixed-maturity venue. */
  readonly terms?: SignedTerms;
}

export interface Lease {
  readonly id: bigint; readonly parent: bigint | null; readonly depth: number; readonly holder: string;
  readonly mandateHash: string; readonly epoch: number; readonly actions: number; readonly pools: readonly string[];
  readonly maxAction: bigint; readonly budget: bigint; readonly reserved: bigint; readonly spent: bigint;
  readonly expiresAt: bigint; readonly revoked: boolean;
}
/** The acting lease first, then every ancestor up to the root. */
export type LeaseChain = readonly Lease[];

/** An amount the worker has committed to but the chain has not yet recorded. */
export interface Outstanding { readonly nonce: string; readonly leaseId: bigint; readonly pool: string; readonly amount: bigint }

export interface VaultState {
  readonly networkId: string; readonly vault: string;
  readonly idle: bigint;
  readonly positions: readonly { readonly pool: string; readonly value: bigint }[];
  readonly debt: bigint;
  /** null when no health was read. */
  readonly healthBps: number | null;
  readonly pendingExitClaims: bigint;
  /** Use already recorded by the authority contract in the period containing `now`. */
  readonly periodSpent: bigint;
  /** Nonces already consumed on chain for the plan's holder. */
  readonly usedNonces: readonly string[];
  readonly outstanding: readonly Outstanding[];
}

export const ORACLE_CODES = ["OK", "STALE_ORACLE", "ORACLE_DIVERGENCE", "DEPEG_GUARD", "MISSING_FEED", "INVALID_PRICE"] as const;
export type OracleCode = (typeof ORACLE_CODES)[number];

/** What the kernel reads from a market snapshot. packages/intelligence produces it; `hash` is the snapshot content hash. */
export interface DecisionSnapshot {
  readonly hash: string; readonly networkId: string; readonly ledgerFrom: number; readonly ledgerTo: number;
  readonly expiresAt: bigint;
  readonly oracle: {
    readonly code: OracleCode; readonly maxAge: bigint; readonly maxDevBps: number;
    /** Oldest feed time behind an OK decision; null otherwise. */
    readonly oldestFeedTime: bigint | null;
  };
  /**
   * `kind` says what the reader matched the address to, from the adapter's pinned manifest: "VENUE" is a Sync venue
   * contract, anything else a lending pool. An address not marked "VENUE" can never be entered or exited.
   */
  readonly pools: readonly {
    readonly pool: string; readonly wasmHash: string; readonly kind?: "POOL" | "VENUE";
    /**
     * Whether the protocol takes new money now, as the adapter read it. A lending pool must say true before anything is
     * supplied or borrowed; a venue that says false cannot be entered. Exits and repayments ignore it.
     */
    readonly open?: boolean;
    /** Present for a fixed-maturity venue. */
    readonly term?: VenueTerm;
  }[];
}

/** Read from the venue at `observedAt` (ledger time). */
export interface VenueTerm {
  readonly maturity: bigint;
  /** Base atoms of this venue's position that could be exited now: the venue's `value` of its `max_exit`. */
  readonly exitableValue: bigint;
  readonly observedAt: bigint;
}

export interface Now { readonly time: bigint; readonly ledger: number }

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const address = z.string().regex(/^[GC][A-Z2-7]{55}$/);
const atoms = z.bigint().min(0n).max(I128_MAX);
const u64 = z.bigint().min(0n).max((1n << 64n) - 1n);
const u32 = z.number().int().min(0).max(0xffffffff);

const common = {
  schemaVersion: z.literal(1), networkId: hex32, vault: address, mandateHash: hex32, epoch: u32,
  snapshotHash: hex32, deadline: u64,
};
const holdPlan = z.strictObject({ ...common, action: z.literal("HOLD") });
const movePlan = z.strictObject({
  ...common,
  action: z.enum(["SUPPLY", "WITHDRAW", "SUPPLY_COLLATERAL", "WITHDRAW_COLLATERAL", "BORROW", "REPAY", "ENTER", "EXIT"]),
  agent: address, leaseId: u64, pool: address, asset: address, amount: atoms, minEffect: atoms, nonce: hex32,
});
export const CandidatePlanSchema = z.discriminatedUnion("action", [holdPlan, movePlan]);
export type CandidatePlan = Readonly<z.infer<typeof CandidatePlanSchema>>;
export type MovePlan = Readonly<z.infer<typeof movePlan>>;

const DECIMAL_FIELDS = ["deadline", "leaseId", "amount", "minEffect"];

/** Boundary parser for a plan proposed as JSON: integers wider than u32 must be canonical decimal strings. */
export function parsePlan(input: unknown): CandidatePlan {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Refusal("PLAN_INVALID");
  const copy: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  for (const field of DECIMAL_FIELDS) {
    const text = copy[field];
    if (text === undefined) continue;
    if (typeof text !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(text)) throw new Refusal("PLAN_INVALID", { field });
    copy[field] = BigInt(text);
  }
  const parsed = CandidatePlanSchema.safeParse(copy);
  if (!parsed.success) throw new Refusal("PLAN_INVALID", { field: parsed.error.issues[0]?.path.join(".") ?? "" });
  return Object.freeze(parsed.data);
}
