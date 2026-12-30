/**
 * Read-only facts for the pinned Aquarius concentrated test pool. Reuses `readPool`, with no new network, provider,
 * registry or main-network call. Any figure not read is null, never 0.
 */
import { Refusal } from "@sync-stellar/domain";
import { readPool, type AquariusRpc, type ReadOptions } from "./core.ts";
import { AQUARIUS_POOL, AQUARIUS_REVIEWED_ON, CODE_OWNER, CONCENTRATED_RELEASE_HASH, FEE_BPS, TICK_SPACING, TOKEN0, TOKEN1 } from "./pins.ts";

export const AQUARIUS_CODE_CHANGED = "this pool's code changed" as const;
export const AQUARIUS_CODE_PENDING = "a change of this pool's code is waiting" as const;

export interface AquariusPoolFacts {
  readonly protocol: "aquarius";
  readonly kind: "CONCENTRATED";
  readonly network: "TEST";
  readonly address: string;
  readonly reviewedOn: string;
  readonly codeHash: string | null;
  readonly pinnedCodeHash: string;
  readonly codeChanged: boolean;
  /** New code is announced and not running yet. Sync swaps with neither. */
  readonly codePending: boolean;
  readonly codeNote: string | null;
  readonly token0: string;
  readonly token1: string;
  readonly feeBps: number | null;
  readonly tickSpacing: number | null;
  readonly admin: string | null;
  readonly reserve0: bigint | null;
  readonly reserve1: bigint | null;
  readonly activeLiquidity: bigint | null;
  readonly totalShares: bigint | null;
  readonly sqrtPriceX96: bigint | null;
  readonly tick: number | null;
  readonly killed: boolean | null;
  readonly emergencyMode: boolean | null;
  readonly ledger: number | null;
  readonly closeTime: bigint | null;
  readonly observedTime: bigint;
  /* Always null without extra calls, a second source, or stored history; listed in `missing`. */
  readonly depositKilled: null;
  readonly balanceCheck: null;
  readonly valueUsdAtoms: null;
  readonly offMarketBps: null;
  readonly depth1Pct: null;
  readonly volume: null;
  readonly feeIncome: null;
  readonly rewards: null;
  readonly adminBehind: null;
  readonly ageFirstSeen: null;
  readonly audits: null;
  readonly missing: readonly string[];
}

const HEX_64 = /^[0-9a-f]{64}$/;

const BASE_MISSING: readonly string[] = [
  "depositKilled: get_is_killed_deposit not read by the pinned reader",
  "balanceCheck: token balance(pool) not read alongside get_reserves",
  "valueUsdAtoms: no two independent market price feeds in this reader",
  "offMarketBps: no two independent market price feeds in this reader",
  "depth1Pct: depth quote requires extra swap simulations",
  "volume: needs events from many days",
  "feeIncome: needs events from many days",
  "rewards: reward settings not read",
  "adminBehind: cannot see who holds a key or how many signatures it needs",
  "ageFirstSeen: no stored pool history yet",
  "audits: no dated audit file wired for this pool",
];

function emptyFacts(observedTime: bigint, codeHash: string | null, code: "CHANGED" | "PENDING", extraMissing: readonly string[]): AquariusPoolFacts {
  return {
    protocol: "aquarius",
    kind: "CONCENTRATED",
    network: "TEST",
    address: AQUARIUS_POOL,
    reviewedOn: AQUARIUS_REVIEWED_ON,
    codeHash,
    pinnedCodeHash: CONCENTRATED_RELEASE_HASH,
    codeChanged: code === "CHANGED",
    codePending: code === "PENDING",
    codeNote: code === "CHANGED" ? AQUARIUS_CODE_CHANGED : AQUARIUS_CODE_PENDING,
    token0: TOKEN0,
    token1: TOKEN1,
    feeBps: null,
    tickSpacing: null,
    admin: CODE_OWNER,
    reserve0: null,
    reserve1: null,
    activeLiquidity: null,
    totalShares: null,
    sqrtPriceX96: null,
    tick: null,
    killed: null,
    emergencyMode: null,
    ledger: null,
    closeTime: null,
    observedTime,
    depositKilled: null,
    balanceCheck: null,
    valueUsdAtoms: null,
    offMarketBps: null,
    depth1Pct: null,
    volume: null,
    feeIncome: null,
    rewards: null,
    adminBehind: null,
    ageFirstSeen: null,
    audits: null,
    missing: [...BASE_MISSING, ...extraMissing],
  };
}

export async function readAquariusPoolFacts(server: AquariusRpc, options: ReadOptions = {}): Promise<AquariusPoolFacts> {
  const observedTime = BigInt((options.now ?? (() => Math.floor(Date.now() / 1000)))());
  try {
    const snapshot = await readPool(server, { now: () => Number(observedTime) });
    return {
      protocol: "aquarius",
      kind: "CONCENTRATED",
      network: "TEST",
      address: snapshot.pool,
      reviewedOn: AQUARIUS_REVIEWED_ON,
      codeHash: snapshot.codeHash,
      pinnedCodeHash: CONCENTRATED_RELEASE_HASH,
      codeChanged: false,
      codePending: false,
      codeNote: null,
      token0: snapshot.token0,
      token1: snapshot.token1,
      feeBps: FEE_BPS,
      tickSpacing: TICK_SPACING,
      admin: snapshot.configContract,
      reserve0: snapshot.reserve0,
      reserve1: snapshot.reserve1,
      activeLiquidity: snapshot.activeLiquidity,
      totalShares: snapshot.totalShares,
      sqrtPriceX96: snapshot.sqrtPriceX96,
      tick: snapshot.tick,
      killed: snapshot.killed,
      emergencyMode: snapshot.emergencyMode,
      ledger: snapshot.ledger,
      closeTime: snapshot.closeTime,
      observedTime: snapshot.observedTime,
      depositKilled: null,
      balanceCheck: null,
      valueUsdAtoms: null,
      offMarketBps: null,
      depth1Pct: null,
      volume: null,
      feeIncome: null,
      rewards: null,
      adminBehind: null,
      ageFirstSeen: null,
      audits: null,
      missing: [...BASE_MISSING],
    };
  } catch (error) {
    if (error instanceof Refusal && (error.code === "CODE_MISMATCH" || error.code === "PENDING_RELEASE")) {
      const actual = typeof error.detail.actual === "string" && HEX_64.test(error.detail.actual) ? error.detail.actual : null;
      return error.code === "PENDING_RELEASE"
        ? emptyFacts(observedTime, null, "PENDING", ["poolState: not read because a change of the pool's code is waiting"])
        : emptyFacts(observedTime, actual, "CHANGED", ["poolState: not read because pool code identity changed"]);
    }
    throw error;
  }
}
