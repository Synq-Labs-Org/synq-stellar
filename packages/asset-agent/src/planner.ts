/**
 * The read-only planner. It is shown numbers and pool addresses of one group, never a name, message, invoice or web page,
 * and it answers with an action, an asset, a pool from that list and an amount. Everything else in a ticket (token,
 * vault, agent, nonce, deadline, minimum effect, mandate) is set by code from the signed terms. It never pays an expense.
 */
import { z } from "zod";

/** EURC is a euro group's one coin, in the vault's first slot like the dollar in a dollar group. */
export const PLANNER_ASSETS = ["USDC", "XLM", "EURC"] as const;
export type PlannerAsset = (typeof PLANNER_ASSETS)[number];

export interface PlannerPool {
  readonly pool: string; readonly value: bigint; readonly liquidity: bigint; readonly maxExposureBps: number;
  /** From the review of the pool: NO_NEW takes nothing more, LEAVE is brought back while it can be. Left out: OK. */
  readonly verdict?: "OK" | "NO_NEW" | "LEAVE";
}
export interface PlannerAssetView {
  readonly asset: PlannerAsset;
  readonly free: bigint;
  readonly earmarked: bigint;
  /** Cash and positions, rounded down. */
  readonly held: bigint;
  readonly minLiquidBps: number;
  readonly maxAction: bigint;
  /** What the lease's budget and this period still allow. */
  readonly budgetLeft: bigint;
  readonly periodLeft: bigint;
  readonly pools: readonly PlannerPool[];
  /** False for a while after a move: nothing is shuffled between pools then. Left out: true. */
  readonly settled?: boolean;
  /** False once the group's moves for the day are used up: money still comes back, none goes out. Left out: true. */
  readonly maySupply?: boolean;
}
export interface PlannerInput { readonly totalShares: bigint; readonly lockedShares: bigint; readonly assets: readonly PlannerAssetView[] }

export interface AssetPlanner {
  readonly label: string;
  /** The answer is untrusted: it is parsed strictly and checked like any other input. */
  propose(input: PlannerInput): Promise<unknown>;
}

const atoms = z.string().regex(/^[1-9][0-9]{0,37}$/);
export const IntentSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("HOLD") }),
  z.strictObject({ action: z.literal("SUPPLY"), asset: z.enum(PLANNER_ASSETS), pool: z.string().regex(/^C[A-Z2-7]{55}$/), amount: atoms }),
  z.strictObject({ action: z.literal("WITHDRAW"), asset: z.enum(PLANNER_ASSETS), pool: z.string().regex(/^C[A-Z2-7]{55}$/), amount: atoms }),
]);
export type Intent = z.infer<typeof IntentSchema>;

const ceil = (a: bigint, b: bigint, d: bigint) => (a * b + d - 1n) / d;
const least = (...values: bigint[]) => values.reduce((a, b) => (b < a ? b : a));
/** Kept back for the pool's rounding, in atoms. */
const DUST = 2n;

/**
 * What to ask a pool for. A pool that cannot pay all of a position pays a little less each ledger as its borrowers' debt
 * grows, so asking for every last atom it has free is refused when the move is checked again: a hundredth is left.
 */
const payable = (p: PlannerPool) => (p.liquidity >= p.value ? p.value : p.liquidity - p.liquidity / 100n);
/** A piece of a position smaller than this, a hundredth of a coin, is not worth a fee. */
const SCRAP = 100_000n;
/** Less than this is not worth a move between two pools: a tenth of a coin. */
const MIN_MOVE = 1_000_000n;

/**
 * First refill the cash the terms require, then lend what is above it. Between the two: bring money back from a pool that
 * failed its review, and move what is over a pool's limit to another pool. What is spare goes evenly over the pools that
 * pass. No model, no prices, and no chasing of rates, which a pool can say anything about.
 */
export const rulesPlanner: AssetPlanner = {
  label: "rules",
  async propose({ totalShares, lockedShares, assets }) {
    if (totalShares === 0n) return { action: "HOLD" };
    /** Cash that must stay: the reserve and the share of the queued exits (docs/ASSET_VAULT.md 3.6). */
    const need = (a: PlannerAssetView) => ceil(a.held, BigInt(a.minLiquidBps), 10_000n) + ceil(a.held, lockedShares, totalShares);
    const withdraw = (a: PlannerAssetView, p: PlannerPool, amount: bigint) =>
      ({ action: "WITHDRAW", asset: a.asset, pool: p.pool, amount: String(amount) });
    const ok = (p: PlannerPool) => (p.verdict ?? "OK") === "OK";
    const cap = (a: PlannerAssetView, p: PlannerPool) => (a.held * BigInt(p.maxExposureBps)) / 10_000n;
    for (const a of assets) {
      const short = need(a) - a.free;
      // From a pool that failed its review first, then from the one holding most, among those that can pay at all.
      const from = a.pools.filter((p) => p.value > 0n && p.liquidity > 0n)
        .sort((x, y) => Number(y.verdict === "LEAVE") - Number(x.verdict === "LEAVE") || Number(y.value - x.value))[0];
      // Interest alone moves what must stay by a few atoms at a time: not worth a fee unless somebody is waiting to leave.
      if (short > 0n && from && (lockedShares > 0n || short * 1000n > a.held)) {
        const amount = least(short, payable(from), a.maxAction);
        if (amount > 0n && (amount >= short || amount >= from.value || amount > SCRAP)) return withdraw(a, from, amount);
      }
    }
    for (const a of assets) {
      for (const p of a.pools) {
        if (p.verdict !== "LEAVE") continue;
        const amount = least(payable(p), a.maxAction);
        if (amount > DUST && (amount >= p.value || amount > SCRAP)) return withdraw(a, p, amount);
      }
    }
    for (const a of assets) {
      if (a.pools.length < 2 || a.settled === false || a.maySupply === false) continue;
      for (const p of a.pools.filter(ok)) {
        const over = p.value - cap(a, p);
        const elsewhere = a.pools.some((q) => q !== p && ok(q) && cap(a, q) - q.value > MIN_MOVE);
        // Only as much as the lease could lend again elsewhere.
        const amount = least(over, payable(p), a.maxAction, a.budgetLeft, a.periodLeft);
        if (elsewhere && amount > MIN_MOVE && over > p.value / 50n) return withdraw(a, p, amount);
      }
    }
    for (const a of assets) {
      if (a.maySupply === false) continue;
      const spare = least(a.free - a.earmarked, a.free - need(a));
      const open = a.pools.filter((p) => p.value > 0n).length;
      const usable = a.pools.filter((p) => ok(p) && (p.value > 0n || open < 2));
      const many = a.pools.length > 1;
      const share = many && usable.length ? (a.held - need(a)) / BigInt(usable.length) : a.held;
      const target = (p: PlannerPool) => least(cap(a, p), share);
      for (const p of many ? [...usable].sort((x, y) => Number((target(y) - y.value) - (target(x) - x.value))) : usable) {
        const amount = least(spare, target(p) - p.value, a.maxAction, a.budgetLeft, a.periodLeft) - DUST;
        if (amount <= DUST || (many && p.value > 0n && (amount < MIN_MOVE || a.settled === false))) continue;
        return { action: "SUPPLY", asset: a.asset, pool: p.pool, amount: String(amount) };
      }
      // Even shares met and cash still spare, as after one pool stopped taking money: up to each pool's own limit.
      if (many) {
        for (const p of usable) {
          const amount = least(spare, cap(a, p) - p.value, a.maxAction, a.budgetLeft, a.periodLeft) - DUST;
          if (amount >= MIN_MOVE && (p.value === 0n || a.settled !== false)) return { action: "SUPPLY", asset: a.asset, pool: p.pool, amount: String(amount) };
        }
      }
    }
    return { action: "HOLD" };
  },
};
