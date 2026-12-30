/**
 * Typed builders for the only calls the vault makes. Each returns the action-specific fields of the vault's Ticket;
 * the kernel adds agent, lease, nonce, deadline and hashes, and the vault builds the pool request itself. There is
 * no builder for an arbitrary contract, function, recipient or request type. The contract remains authoritative.
 */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal, checkI128 } from "@sync-stellar/domain";
import {
  SCALAR_7, SCALAR_12, accrualMargin, availableLiquidity, backstopMeetsMinimum, bTokens, bTokensBurned, bTokensMinted, dTokens, dTokensBurned,
  dTokensMinted, debtValue, mulDivCeil, rateQuotes, supplyValue, utilisation, type Atoms,
} from "./math.ts";
import { BLEND_POOL, TRUST } from "./pins.ts";
import { positionHealth, readPoolStanding, reserveOf, type Holding, type Snapshot } from "./reads.ts";
import { checkSimulationLedger, type PositionKind } from "./simulation.ts";

/** Vault action bit and Blend request type. */
export const ACTIONS = {
  SUPPLY: { bit: 1, requestType: 0 },
  WITHDRAW: { bit: 2, requestType: 1 },
  SUPPLY_COLLATERAL: { bit: 4, requestType: 2 },
  WITHDRAW_COLLATERAL: { bit: 8, requestType: 3 },
  BORROW: { bit: 16, requestType: 4 },
  REPAY: { bit: 32, requestType: 5 },
} as const;
export type ActionName = keyof typeof ACTIONS;

export interface VaultAction {
  readonly action: ActionName;
  readonly actionBit: number;
  readonly requestType: number;
  readonly pool: string;
  readonly asset: string;
  readonly amount: Atoms;
  /** Lowest measured effect the vault may accept: position gained, tokens received or debt reduced. */
  readonly minEffect: Atoms;
  /** The single token transfer out of the vault this call authorizes; null when the pool pays the vault. */
  readonly transferFromVault: Atoms | null;
  readonly ledger: number;
  readonly ledgerTime: bigint;
  readonly trust: typeof TRUST;
}

export interface BuildContext {
  readonly snapshot: Snapshot;
  /** Wall clock, unix seconds. */
  readonly now: bigint;
  /** Ledger of the vault's previous write to this pool, or null. */
  readonly lastWriteLedger: number | null;
}

/** The mandate's DebtRule and oracle limit. */
export interface DebtPolicy {
  readonly asset: string;
  readonly maxDebt: Atoms;
  readonly minHealthBps: bigint;
  readonly oracleMaxAgeSecs: bigint;
}

export const MAX_SNAPSHOT_AGE_SECS = 60n;
/** Interest that may accrue between this read and execution is bounded over this window. */
export const ACCRUAL_HORIZON_SECS = 300n;
/** The pool's own floor is a health factor of 1.00001; in whole basis points that is 10001. */
export const POOL_MIN_HEALTH_BPS = 10_001n;

function prepare(ctx: BuildContext, asset: string, amount: Atoms, kind: PositionKind) {
  const found = reserveOf(ctx.snapshot, asset);
  checkI128(amount);
  if (amount === 0n) throw new Refusal("ZERO_AMOUNT");
  const age = ctx.now - ctx.snapshot.ledgerTime;
  if (age > MAX_SNAPSHOT_AGE_SECS) throw new Refusal("STALE_SNAPSHOT", { ageSeconds: String(age) });
  const { reserve } = found;
  checkSimulationLedger(
    { ledger: ctx.snapshot.ledger, ledgerTime: reserve.ledgerTime },
    kind === "SUPPLY" ? reserve.supplyEmissionTime : reserve.debtEmissionTime,
    ctx.lastWriteLedger,
  );
  return found;
}

function action(
  ctx: BuildContext, name: ActionName, asset: string, amount: Atoms, minEffect: Atoms, transferFromVault: Atoms | null,
): VaultAction {
  return Object.freeze({
    action: name, actionBit: ACTIONS[name].bit, requestType: ACTIONS[name].requestType, pool: BLEND_POOL.address, asset,
    amount, minEffect, transferFromVault, ledger: ctx.snapshot.ledger, ledgerTime: ctx.snapshot.ledgerTime, trust: TRUST,
  });
}

const changed = (snapshot: Snapshot, index: number, next: Holding): Holding[] =>
  snapshot.holdings.map((h, i) => (i === index ? next : h));

/** Position entries the pool counts against max_positions; plain supply is not counted. */
const counted = (holdings: readonly Holding[]): number =>
  holdings.reduce((n, h) => n + (h.collateral > 0n ? 1 : 0) + (h.debt > 0n ? 1 : 0), 0);

function requirePositionRoom(snapshot: Snapshot, next: readonly Holding[]): void {
  if (counted(next) > counted(snapshot.holdings) && counted(next) > snapshot.maxPositions) throw new Refusal("MAX_POSITIONS");
}

/** `value` atoms measured after conversion to pool tokens and back can lose up to one token's worth and one atom. */
const floorEffect = (value: Atoms, rate: bigint): Atoms => {
  const out = value - mulDivCeil(rate, 1n, SCALAR_12) - 2n;
  return out > 0n ? out : 1n;
};

/**
 * New money enters only an active pool (status 0 admin active, 1 active) whose backstop holds the pool's minimum.
 * 2 and 3 are on ice, 4 and 5 frozen, 6 setup. The contract still accepts supply on ice; we do not. Exits and
 * repayments never come through here.
 */
export function requireOpenToNewPositions(snapshot: Pick<Snapshot, "status" | "backstop">): void {
  if (snapshot.status !== 0 && snapshot.status !== 1) {
    throw new Refusal("POOL_STATUS", { status: String(snapshot.status) });
  }
  const backstop = snapshot.backstop;
  if (!backstop) throw new Refusal("BACKSTOP_UNAVAILABLE");
  if (!backstopMeetsMinimum(backstop.blnd, backstop.usdc)) {
    throw new Refusal("BACKSTOP_BELOW_MINIMUM", { blnd: String(backstop.blnd), usdc: String(backstop.usdc) });
  }
}

export function acceptsNewPositions(snapshot: Pick<Snapshot, "status" | "backstop">): boolean {
  try {
    requireOpenToNewPositions(snapshot);
    return true;
  } catch (error) {
    if (error instanceof Refusal) return false;
    throw error;
  }
}

/** `acceptsNewPositions` for a pool another adapter sits on, read on its own. Throws when the pool cannot be read. */
export async function readPoolOpen(client: ChainClient, pool: string): Promise<{ open: boolean; ledger: number; digest: string }> {
  const standing = await readPoolStanding(client, pool);
  return { open: acceptsNewPositions(standing), ledger: standing.ledger, digest: standing.digest };
}

export function buildSupply(
  ctx: BuildContext,
  input: { asset: string; amount: Atoms; idle: Atoms; collateral?: boolean },
): VaultAction {
  const { reserve: r, holding } = prepare(ctx, input.asset, input.amount, "SUPPLY");
  if (!r.enabled) throw new Refusal("RESERVE_DISABLED");
  requireOpenToNewPositions(ctx.snapshot);
  if (input.amount > input.idle) throw new Refusal("INSUFFICIENT_IDLE");
  const minted = bTokensMinted(input.amount, r.bRate);
  if (minted === 0n) throw new Refusal("AMOUNT_TOO_SMALL");
  if (supplyValue(bTokens(r.bSupply + minted), r.bRate) > r.supplyCap) throw new Refusal("SUPPLY_CAP");
  if (input.collateral) {
    requirePositionRoom(ctx.snapshot, changed(ctx.snapshot, r.index, { ...holding, collateral: bTokens(holding.collateral + minted) }));
  }
  return action(ctx, input.collateral ? "SUPPLY_COLLATERAL" : "SUPPLY", input.asset, input.amount,
    floorEffect(input.amount, r.bRate), input.amount);
}

export type WithdrawResult =
  | { readonly status: "READY"; readonly action: VaultAction }
  | {
    /** Nothing has been paid. `serviceable` is what can be asked for now; `pending` stays in the pool. */
    readonly status: "PENDING_EXIT";
    readonly reason: "INSUFFICIENT_LIQUIDITY";
    readonly requested: Atoms;
    /** The request capped at the position: serviceable + pending. */
    readonly claimable: Atoms;
    readonly serviceable: Atoms;
    readonly pending: Atoms;
    readonly expiresAt: bigint;
    readonly ledger: number;
    readonly ledgerTime: bigint;
    readonly action: VaultAction | null;
    readonly trust: typeof TRUST;
  };

export function buildWithdraw(
  ctx: BuildContext,
  input: {
    asset: string; amount: Atoms; expiresAt: bigint; collateral?: boolean;
    /** Required to withdraw collateral while anything is owed. */
    debtPolicy?: DebtPolicy;
  },
): WithdrawResult {
  const { reserve: r, holding } = prepare(ctx, input.asset, input.amount, "SUPPLY");
  if (input.expiresAt <= ctx.now) throw new Refusal("EXPIRED");
  const name = input.collateral ? "WITHDRAW_COLLATERAL" : "WITHDRAW";
  const held = input.collateral ? holding.collateral : holding.supply;
  const value = supplyValue(held, r.bRate);
  if (value === 0n) throw new Refusal("NO_POSITION");
  const claimable = input.amount < value ? input.amount : value;
  const apr = rateQuotes(r, ctx.snapshot.backstopTakeRate).supply.rateWad;
  const liquidity = availableLiquidity(r);
  // Borrowing between now and execution can still shrink this; the pool then rejects the call and pays nothing.
  const headroom = accrualMargin(debtValue(r.dSupply, r.dRate), rateQuotes(r, 0n).borrow.rateWad, ACCRUAL_HORIZON_SECS);
  const usable = liquidity > headroom ? liquidity - headroom : 0n;
  const serviceable = claimable < usable ? claimable : usable;

  if (input.collateral && serviceable > 0n) {
    const burn = bTokensBurned(serviceable, r.bRate);
    const next = changed(ctx.snapshot, r.index, { ...holding, collateral: bTokens(burn >= held ? 0n : held - burn) });
    requireHealth(ctx.snapshot, next, input.debtPolicy);
  }
  // A full exit offers slightly more than the value read, so accrued interest is not left behind.
  const full = serviceable === value && input.amount >= value;
  const amount = full ? value + accrualMargin(value, apr, ACCRUAL_HORIZON_SECS) : serviceable;
  const call = serviceable > 0n ? action(ctx, name, input.asset, amount, serviceable, null) : null;
  if (call && serviceable === claimable) return { status: "READY", action: call };
  return {
    status: "PENDING_EXIT", reason: "INSUFFICIENT_LIQUIDITY", requested: input.amount, claimable, serviceable,
    pending: claimable - serviceable, expiresAt: input.expiresAt, ledger: ctx.snapshot.ledger,
    ledgerTime: ctx.snapshot.ledgerTime, action: call, trust: TRUST,
  };
}

/** Refuses unless the changed holdings stay at or above both the policy floor and the pool's floor. */
function requireHealth(snapshot: Snapshot, next: readonly Holding[], policy: DebtPolicy | undefined): void {
  if (next.every((h) => h.debt === 0n)) return;
  if (!policy) throw new Refusal("DEBT_POLICY_REQUIRED");
  const { health, collateralBase } = positionHealth(snapshot, next, policy.oracleMaxAgeSecs);
  if (health.status === "NO_DEBT") return;
  if (health.status !== "OK") throw new Refusal(health.status, { asset: health.asset });
  const floor = policy.minHealthBps > POOL_MIN_HEALTH_BPS ? policy.minHealthBps : POOL_MIN_HEALTH_BPS;
  if (health.bps < floor) throw new Refusal("HEALTH_TOO_LOW", { healthBps: String(health.bps), minBps: String(floor) });
  if (collateralBase < snapshot.minCollateral) throw new Refusal("MIN_COLLATERAL");
}

export function buildBorrow(
  ctx: BuildContext,
  input: { asset: string; amount: Atoms; debtPolicy: DebtPolicy | null },
): VaultAction {
  // An ordinary group mandate has no DebtRule.
  const policy = input.debtPolicy;
  if (!policy) throw new Refusal("BORROW_DENIED");
  if (input.asset !== policy.asset) throw new Refusal("DEBT_ASSET_MISMATCH");
  const { reserve: r, holding } = prepare(ctx, input.asset, input.amount, "DEBT");
  if (!r.enabled) throw new Refusal("RESERVE_DISABLED");
  requireOpenToNewPositions(ctx.snapshot);
  const minted = dTokensMinted(input.amount, r.dRate);
  const debt = dTokens(holding.debt + minted);
  if (debtValue(debt, r.dRate) > policy.maxDebt) throw new Refusal("MAX_DEBT");
  const after = utilisation(debtValue(dTokens(r.dSupply + minted), r.dRate), supplyValue(r.bSupply, r.bRate));
  if (input.amount > r.cash || after >= SCALAR_7 || after > r.maxUtil) throw new Refusal("INSUFFICIENT_LIQUIDITY");
  const next = changed(ctx.snapshot, r.index, { ...holding, debt });
  requirePositionRoom(ctx.snapshot, next);
  requireHealth(ctx.snapshot, next, policy);
  return action(ctx, "BORROW", input.asset, input.amount, input.amount, null);
}

/** Reduces risk, so it needs no oracle, health check or active pool status. Never offers more than owed plus accrual. */
export function buildRepay(
  ctx: BuildContext,
  input: { asset: string; amount: Atoms; idle: Atoms },
): VaultAction {
  const { reserve: r, holding } = prepare(ctx, input.asset, input.amount, "DEBT");
  const owed = debtValue(holding.debt, r.dRate);
  if (owed === 0n) throw new Refusal("NO_DEBT");
  const ceiling = owed + accrualMargin(owed, rateQuotes(r, 0n).borrow.rateWad, ACCRUAL_HORIZON_SECS);
  const amount = [input.amount, ceiling, input.idle].reduce((a, b) => (b < a ? b : a));
  if (amount <= 0n) throw new Refusal("INSUFFICIENT_IDLE");
  if (dTokensBurned(amount, r.dRate) === 0n) throw new Refusal("AMOUNT_TOO_SMALL");
  return action(ctx, "REPAY", input.asset, amount, floorEffect(amount < owed ? amount : owed, r.dRate), amount);
}
