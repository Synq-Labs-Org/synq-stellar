/** What the watch reads, and what it is read through. Only reads: nothing here can sign or send. */
import type { AssetGroup } from "@sync-stellar/asset-groups";

export const WATCH_KINDS = [
  "HELD", "CASH_LOW", "ENDING", "AGENT_REFUSED", "PROPOSAL_WAITING", "SERVICE_STOPPED", "CANNOT_CHECK",
  "POOL_STOPPED", "BACKSTOP_SHORT", "LENT_OUT", "FREE_LOW", "POOL_CODE",
] as const;
export type WatchKind = (typeof WATCH_KINDS)[number];
export const POOL_KINDS = ["POOL_STOPPED", "BACKSTOP_SHORT", "LENT_OUT", "FREE_LOW", "POOL_CODE"] as const;

export interface ActiveRules {
  readonly hash: string;
  readonly paused: boolean;
  readonly agentRevoked: boolean;
  /** Seconds, by the chain's clock. */
  readonly expiresAt: number;
  readonly agentExpiresAt: number;
  /** The least share of each asset the signed rules keep as cash, `[usdc, xlm]`. */
  readonly reserveBps: readonly [number, number];
  readonly pools: readonly { readonly pool: string; readonly asset: number }[];
}

/** One look at one group, all of it read about the same ledger. Amounts are atoms. */
export interface GroupReading {
  readonly ledger: number;
  readonly closeSecs: number;
  readonly active: ActiveRules | null;
  readonly proposal: { readonly hash: string; readonly deadline: number } | null;
  readonly totalShares: bigint;
  readonly free: readonly [bigint, bigint];
  readonly earmarked: readonly [bigint, bigint];
  /** Everything held of each asset, cash and lent. */
  readonly held: readonly [bigint, bigint];
  /** The vault's money in each pool. Null where the pool gives no figure that can be read. */
  readonly positions: readonly { readonly pool: string; readonly asset: number; readonly part: bigint | null }[];
}

/** A pool asked now, to confirm what the recorder's rows say. Status and coins are read only from reviewed code. */
export interface PoolNow {
  readonly codeHash: string;
  readonly status: number | null;
  readonly enabled: Readonly<Record<string, boolean | null>>;
}

export interface WatchChain {
  latest(): Promise<{ ledger: number; closeSecs: number }>;
  group(group: AssetGroup): Promise<GroupReading>;
  pool(pool: string, coins: readonly string[]): Promise<PoolNow>;
}
