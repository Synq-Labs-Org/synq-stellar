import { I128_MAX } from "@sync-stellar/domain";
import { isNarrower } from "./lease.ts";
import { isMaturityVenue, maturityReasons } from "./maturity.ts";
import { ticketFor, type Ticket } from "./ticket.ts";
import {
  ACTION, addsRisk, type ActiveMandate, type CandidatePlan, type DecisionSnapshot, type Lease, type LeaseChain, type MovePlan,
  type Now, type VaultState,
} from "./types.ts";

/** Reasons are always reported in this order. */
export const DENY_REASONS = [
  "NETWORK_MISMATCH", "VAULT_MISMATCH", "MANDATE_HASH_MISMATCH", "EPOCH_MISMATCH", "MANDATE_PAUSED", "MANDATE_EXPIRED",
  "AGENT_REVOKED", "AGENT_EXPIRED", "AGENT_MISMATCH", "LEASE_MISMATCH", "LEASE_CHAIN_INVALID", "LEASE_REVOKED",
  "LEASE_EXPIRED", "ACTION_NOT_ALLOWED", "ASSET_NOT_ALLOWED", "POOL_NOT_ALLOWED", "POOL_WASM_MISMATCH", "ACTION_KIND_MISMATCH",
  "POOL_NOT_OPEN",
  "BORROW_NOT_PERMITTED", "NONCE_USED", "INVALID_AMOUNT", "MIN_EFFECT_TOO_LOW",
  "ACTION_LIMIT_EXCEEDED", "PERIOD_LIMIT_EXCEEDED",
  "LEASE_BUDGET_EXCEEDED", "INSUFFICIENT_IDLE", "MIN_LIQUIDITY", "EXPOSURE_LIMIT", "POSITION_INSUFFICIENT",
  "DEBT_LIMIT_EXCEEDED", "HEALTH_TOO_LOW", "UNPRICED_POSITION", "PLAN_EXPIRED", "DEADLINE_BEYOND_AUTHORITY",
  "SNAPSHOT_MISMATCH", "SNAPSHOT_EXPIRED", "ORACLE_LIMITS_MISMATCH", "STALE_ORACLE", "ORACLE_DIVERGENCE",
  "DEPEG_GUARD", "MISSING_FEED", "INVALID_PRICE",
  "LIQUIDITY_HORIZON_UNKNOWN", "MATURITY_DATA_MISSING", "MATURITY_DATA_STALE", "MARKET_MATURED", "NO_EXIT_BEFORE_HORIZON",
] as const;
export type DenyReason = (typeof DENY_REASONS)[number];

export type Decision =
  | { readonly verdict: "ALLOW"; readonly ticket: Ticket | null }
  | { readonly verdict: "DENY"; readonly reasons: readonly DenyReason[] };

const BPS = 10_000n;
const total = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n);

type Deny = (reason: DenyReason) => void;

function checkLease(plan: MovePlan, mandate: ActiveMandate, chain: LeaseChain, now: Now, deny: Deny): Lease | null {
  const leaf = chain[0];
  const root = chain[chain.length - 1];
  if (!leaf || !root) { deny("LEASE_MISMATCH"); return null; }
  const p = mandate.params;
  if (leaf.id !== plan.leaseId) deny("LEASE_MISMATCH");
  if (leaf.holder !== plan.agent || root.holder !== p.agent) deny("AGENT_MISMATCH");

  const narrowed = chain.every((lease, i) => {
    const parent = chain[i + 1];
    return parent ? isNarrower(lease, parent) : lease.parent === null && lease.depth === 0;
  });
  // A child cannot be wider than its root, so bounding the root by the mandate bounds the whole chain.
  const rootBounded = root.maxAction <= p.maxAction && root.budget <= p.agentBudget && root.expiresAt <= p.agentExpiresAt
    && root.pools.every((pool) => p.pools.some((r) => r.pool === pool));
  if (!narrowed || !rootBounded) deny("LEASE_CHAIN_INVALID");

  for (const lease of chain) {
    if (lease.mandateHash !== mandate.hash) deny("MANDATE_HASH_MISMATCH");
    if (lease.epoch !== mandate.epoch) deny("EPOCH_MISMATCH");
    if (lease.revoked) deny("LEASE_REVOKED");
    if (now.time >= lease.expiresAt) deny("LEASE_EXPIRED");
  }
  return leaf;
}

function checkMove(
  plan: MovePlan, mandate: ActiveMandate, state: VaultState, chain: LeaseChain, snapshot: DecisionSnapshot, now: Now,
  deny: Deny,
): void {
  const p = mandate.params;
  const { action, amount, pool } = plan;
  if (mandate.paused) deny("MANDATE_PAUSED");
  if (now.time >= p.expiresAt) deny("MANDATE_EXPIRED");
  if (mandate.agentRevoked) deny("AGENT_REVOKED");
  if (now.time >= p.agentExpiresAt) deny("AGENT_EXPIRED");

  const lease = checkLease(plan, mandate, chain, now, deny);

  const rule = p.pools.find((r) => r.pool === pool);
  if (!rule || !lease?.pools.includes(pool)) deny("POOL_NOT_ALLOWED");
  const observed = snapshot.pools.filter((s) => s.pool === pool);
  if (rule && (observed.length === 0 || observed.some((s) => s.wasmHash !== rule.wasmHash))) deny("POOL_WASM_MISMATCH");

  // The vault refuses ENTER and EXIT on a pool and every pool action on a venue.
  const venueAction = action === "ENTER" || action === "EXIT";
  const venue = venueAction ? observed.length > 0 && observed.every((s) => s.kind === "VENUE") : observed.some((s) => s.kind === "VENUE");
  if (venueAction !== venue) deny("ACTION_KIND_MISMATCH");

  if (!lease || (lease.actions & ACTION[action]) === 0) deny("ACTION_NOT_ALLOWED");
  const debtSandbox = !venueAction && action !== "SUPPLY" && action !== "WITHDRAW";
  if (debtSandbox && !p.debt) deny("BORROW_NOT_PERMITTED");
  const isDebtAsset = action === "BORROW" || action === "REPAY";
  if (plan.asset !== (isDebtAsset ? p.debt?.asset : p.asset)) deny("ASSET_NOT_ALLOWED");

  if (state.usedNonces.includes(plan.nonce) || state.outstanding.some((o) => o.nonce === plan.nonce)) deny("NONCE_USED");
  if (amount <= 0n || amount > I128_MAX || plan.minEffect <= 0n) deny("INVALID_AMOUNT");
  if (venueAction) {
    // A venue trade further than the oracle deviation bound from value reverts, so a lower floor protects nothing.
    const keep = BPS - (BigInt(p.oracleMaxDevBps) < BPS ? BigInt(p.oracleMaxDevBps) : BPS);
    if (plan.minEffect < (amount * keep + BPS - 1n) / BPS) deny("MIN_EFFECT_TOO_LOW");
  }
  if (amount > p.maxAction || (lease && amount > lease.maxAction)) deny("ACTION_LIMIT_EXCEEDED");

  const consumesBudget = addsRisk(action);
  const deploys = consumesBudget && action !== "BORROW";
  // A pool on hold still takes deposits on chain, so an unread state counts as closed.
  if (consumesBudget && observed.some((s) => (venueAction ? s.open === false : s.open !== true))) deny("POOL_NOT_OPEN");
  if (consumesBudget && lease) {
    const committed = total(state.outstanding.map((o) => o.amount));
    if (state.periodSpent + committed + amount > p.maxPeriodSpend) deny("PERIOD_LIMIT_EXCEEDED");
    const onLease = total(state.outstanding.filter((o) => o.leaseId === lease.id).map((o) => o.amount));
    if (lease.spent + lease.reserved + onLease + amount > lease.budget) deny("LEASE_BUDGET_EXCEEDED");
  }

  const position = total(state.positions.filter((x) => x.pool === pool).map((x) => x.value));
  const foreignDebt = state.debt > 0n && p.debt?.asset !== p.asset;
  const committed = total(state.outstanding.map((o) => o.amount));

  if (deploys) {
    // Debt in another asset leaves NAV unpriced, so no limit expressed against NAV can be checked.
    if (foreignDebt) deny("UNPRICED_POSITION");
    const nav = state.idle + total(state.positions.map((x) => x.value)) - (foreignDebt ? 0n : state.debt);
    const idleAfter = state.idle - committed - amount;
    if (idleAfter < 0n) deny("INSUFFICIENT_IDLE");
    const floor = (nav * BigInt(p.minLiquidBps) + BPS - 1n) / BPS;
    if (idleAfter < floor + state.pendingExitClaims) deny("MIN_LIQUIDITY");
    if (rule) {
      const inPool = total(state.outstanding.filter((o) => o.pool === pool).map((o) => o.amount));
      if ((position + inPool + amount) * BPS > nav * BigInt(rule.maxExposureBps)) deny("EXPOSURE_LIMIT");
    }
  }
  if (action === "ENTER" && isMaturityVenue(rule?.wasmHash, observed)) {
    const inPool = total(state.outstanding.filter((o) => o.pool === pool).map((o) => o.amount));
    for (const reason of maturityReasons(mandate, observed, position + inPool + amount, now.time)) deny(reason);
  }
  if ((action === "WITHDRAW" || action === "WITHDRAW_COLLATERAL" || action === "EXIT") && amount > position) deny("POSITION_INSUFFICIENT");
  if (action === "BORROW" && p.debt && state.debt + amount > p.debt.maxDebt) deny("DEBT_LIMIT_EXCEEDED");
  if (action === "REPAY") {
    // Interest accrues after the snapshot, so clearing a debt needs up to 10 bps (at least 1 atom) more. The pool refunds the rest.
    if (state.debt <= 0n || amount > state.debt + (state.debt + 999n) / 1000n) deny("INVALID_AMOUNT");
    if (plan.asset === p.asset && amount > state.idle - committed) deny("INSUFFICIENT_IDLE");
  }
  // Current health only; the vault contract enforces health after the action.
  const reducesHealth = action === "BORROW" || (action === "WITHDRAW_COLLATERAL" && state.debt > 0n);
  if (reducesHealth && p.debt && (state.healthBps === null || state.healthBps < p.debt.minHealthBps)) deny("HEALTH_TOO_LOW");

  if (now.time >= snapshot.expiresAt || snapshot.ledgerTo > now.ledger) deny("SNAPSHOT_EXPIRED");
  const limits = [p.expiresAt, p.agentExpiresAt, snapshot.expiresAt, ...chain.map((l) => l.expiresAt)];
  if (limits.some((limit) => plan.deadline > limit)) deny("DEADLINE_BEYOND_AUTHORITY");

  // Exits and repayment stay possible without a usable price; anything that adds risk does not.
  if (consumesBudget || reducesHealth) {
    const oracle = snapshot.oracle;
    if (oracle.maxAge !== p.oracleMaxAge || oracle.maxDevBps !== p.oracleMaxDevBps) deny("ORACLE_LIMITS_MISMATCH");
    if (oracle.code !== "OK") deny(oracle.code);
    else if (oracle.oldestFeedTime === null) deny("MISSING_FEED");
    else if (now.time - oracle.oldestFeedTime > p.oracleMaxAge) deny("STALE_ORACLE");
  }
}

export function evaluate(
  plan: CandidatePlan, mandate: ActiveMandate, state: VaultState, lease: LeaseChain, snapshot: DecisionSnapshot, now: Now,
): Decision {
  const found = new Set<DenyReason>();
  const deny: Deny = (reason) => { found.add(reason); };
  const p = mandate.params;

  if (plan.networkId !== p.networkId || state.networkId !== p.networkId || snapshot.networkId !== p.networkId) deny("NETWORK_MISMATCH");
  if (plan.vault !== p.vault || state.vault !== p.vault) deny("VAULT_MISMATCH");
  if (plan.mandateHash !== mandate.hash) deny("MANDATE_HASH_MISMATCH");
  if (plan.epoch !== mandate.epoch) deny("EPOCH_MISMATCH");
  if (plan.snapshotHash !== snapshot.hash) deny("SNAPSHOT_MISMATCH");
  if (now.time >= plan.deadline) deny("PLAN_EXPIRED");
  if (plan.action !== "HOLD") checkMove(plan, mandate, state, lease, snapshot, now, deny);

  if (found.size > 0) return { verdict: "DENY", reasons: DENY_REASONS.filter((r) => found.has(r)) };
  return { verdict: "ALLOW", ticket: plan.action === "HOLD" ? null : ticketFor(plan) };
}
