/**
 * The read-only planner. It is shown numbers and pool addresses of one group, never a name, message, invoice or web page,
 * and it answers with an action, an asset, a pool from that list and an amount. Everything else in a ticket (token,
 * vault, agent, nonce, deadline, minimum effect, mandate) is set by code from the signed terms. It never pays an expense.
 */
import { z } from "zod";

export const PLANNER_ASSETS = ["USDC", "XLM"] as const;
export type PlannerAsset = (typeof PLANNER_ASSETS)[number];

export interface PlannerPool { readonly pool: string; readonly value: bigint; readonly liquidity: bigint; readonly maxExposureBps: number }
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

/** First refill the cash the terms require, then lend what is above it. No model, no prices. */
export const rulesPlanner: AssetPlanner = {
  label: "rules",
  async propose({ totalShares, lockedShares, assets }) {
    if (totalShares === 0n) return { action: "HOLD" };
    /** Cash that must stay: the reserve and the share of the queued exits (docs/ASSET_VAULT.md 3.6). */
    const need = (a: PlannerAssetView) => ceil(a.held, BigInt(a.minLiquidBps), 10_000n) + ceil(a.held, lockedShares, totalShares);
    for (const a of assets) {
      const short = need(a) - a.free;
      const from = [...a.pools].sort((x, y) => (y.value > x.value ? 1 : -1))[0];
      if (short > 0n && from) {
        const amount = least(short, from.value, from.liquidity, a.maxAction);
        if (amount > 0n) return { action: "WITHDRAW", asset: a.asset, pool: from.pool, amount: String(amount) };
      }
    }
    for (const a of assets) {
      const spare = least(a.free - a.earmarked, a.free - need(a));
      const open = a.pools.filter((p) => p.value > 0n).length;
      for (const p of a.pools) {
        if (p.value === 0n && open >= 2) continue;
        const room = (a.held * BigInt(p.maxExposureBps)) / 10_000n - p.value;
        const amount = least(spare, room, a.maxAction, a.budgetLeft, a.periodLeft) - DUST;
        if (amount > DUST) return { action: "SUPPLY", asset: a.asset, pool: p.pool, amount: String(amount) };
      }
    }
    return { action: "HOLD" };
  },
};
