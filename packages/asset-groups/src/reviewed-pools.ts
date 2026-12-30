/**
 * The lending pools this build has reviewed, for a person to pick instead of pasting an address. Never a pool only
 * because a market lists it: the list is the build's own, and a pool on it is offered only while it runs the pinned code.
 */
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { ASSET_REFUSALS, type AssetReviewedPools, type AssetTermsDto, type ProposeAssetTermsRequest } from "@sync-stellar/schemas";
import { LENDING_POOLS, lendingPool, readBlendPoolFacts, readPoolOpen, type BlendPoolFacts, type LendingPoolPin } from "@sync-stellar/plugin-blend";
import { addressVal } from "./chain.ts";
import { PINNED_POOL_CODE } from "./pinned.ts";
import { NO_TERMS_TEXT } from "./terms.ts";

export interface ReviewedPool { readonly pool: string; readonly name: string; readonly coins: readonly string[]; readonly codeHash: string }

export const REVIEWED_POOLS: readonly ReviewedPool[] = LENDING_POOLS.map((p) => (
  { pool: p.address, name: p.name, coins: p.coins, codeHash: PINNED_POOL_CODE }));

/**
 * The limits a pool is held to on the test network. The code hash says what a pool can do, not what state it is in: these
 * are what the state must be for new money to go in (`max`), and past which the agent brings money back (`leave`).
 */
export const POOL_LIMITS = {
  maxLentBps: 9000, warnLentBps: 8000, leaveLentBps: 9500,
  /** Share of the backstop queued to leave. */
  maxQueuedBps: 2000, leaveQueuedBps: 3000,
  /** The age at which the pool code itself stops using a price. */
  maxPriceAgeSecs: 86_400n,
} as const;
/**
 * Written down, not in use: what to ask before any real money. Besides these numbers: an admin that needs several keys and
 * a delay, two independent price sources within 2% of each other, a pool at least 90 days old, and a backstop of at least
 * 5% of what is supplied.
 */
export const POOL_LIMITS_REAL_MONEY = {
  maxLentBps: 8000, warnLentBps: 7000, leaveLentBps: 9000, maxQueuedBps: 1000, leaveQueuedBps: 2000, maxPriceAgeSecs: 900n,
} as const;

/** Why new money does not go into a pool, in the words a person reads. */
export const POOL_REFUSALS = {
  NOT_LISTED: "Sync has not reviewed this pool.",
  CODE_CHANGED: "The pool's code changed.",
  NOT_FROM_FACTORY: "The pool is not one its factory made.",
  ADMIN_CHANGED: "The pool has a different admin.",
  PRICE_SOURCE_CHANGED: "The pool reads prices from somewhere else.",
  COINS_CHANGED: "The pool lends different coins.",
  UNREADABLE: "The pool could not be read just now.",
  NOT_ACTIVE: "The pool is not taking deposits.",
  BACKSTOP_SMALL: "The pool's safety deposit is below the minimum.",
  BACKSTOP_LEAVING: "Much of the pool's safety deposit is queued to leave.",
  TOO_LENT: "Too little of this coin is free in the pool.",
  NO_PRICE: "A price is missing or old.",
  COIN_OFF: "The pool has this coin switched off.",
  BOOKS_SHORT: "The pool owes more of this coin than it holds and has lent.",
} as const;
export type PoolRefusal = keyof typeof POOL_REFUSALS;
export const POOL_WARNINGS = {
  PRICES_SET_BY_HAND: "Prices in this pool are set by hand.",
  TEST_PRICE_FEED: "Prices come from a public test feed.",
  ONE_KEY_ADMIN: "One key can change this pool's settings.",
  OUR_TEST_POOL: "Sync runs this pool itself. It is on the test network and holds only test money.",
  MOSTLY_LENT: "Most of this coin is lent out.",
} as const;
export type PoolWarning = keyof typeof POOL_WARNINGS;

export interface PoolReview {
  readonly pool: string;
  readonly token: string;
  /** OK: new money may go in. NO_NEW: it may not. LEAVE: nor should what is there stay, while it can come out. */
  readonly verdict: "OK" | "NO_NEW" | "LEAVE";
  readonly refusals: readonly PoolRefusal[];
  readonly warnings: readonly PoolWarning[];
}

/** What the facts of one pool say about lending `token` into it. A figure that was not read is never taken as good. */
export function judgePool(pin: LendingPoolPin, token: string, facts: BlendPoolFacts): PoolReview {
  const refused = new Map<PoolRefusal, boolean>();
  const refuse = (why: PoolRefusal, leave = false) => refused.set(why, leave || (refused.get(why) ?? false));
  const warnings = new Set<PoolWarning>([pin.priceControl === "TEST_FEED" ? "TEST_PRICE_FEED" : "PRICES_SET_BY_HAND"]);
  if (pin.admin.startsWith("G")) warnings.add("ONE_KEY_ADMIN");
  if (pin.ours) warnings.add("OUR_TEST_POOL");

  if (facts.codeChanged) refuse("CODE_CHANGED", true);
  else {
    if (facts.admin === null) refuse("UNREADABLE");
    else if (facts.admin !== pin.admin) refuse("ADMIN_CHANGED", true);
    if (facts.oracle === null) refuse("UNREADABLE");
    else if (facts.oracle !== pin.oracle.address) refuse("PRICE_SOURCE_CHANGED", true);
    if (facts.status === null) refuse("UNREADABLE");
    else if (facts.status > 1) refuse("NOT_ACTIVE", true);
    const cushion = facts.backstop;
    if (!cushion || cushion.q4wPct === null) refuse("UNREADABLE");
    if (cushion && !cushion.meetsMinimum) refuse("BACKSTOP_SMALL", true);
    const queued = cushion?.q4wPct === null || cushion?.q4wPct === undefined ? null : Number(cushion.q4wPct / 1000n);
    if (queued !== null && queued > POOL_LIMITS.maxQueuedBps) refuse("BACKSTOP_LEAVING", queued > POOL_LIMITS.leaveQueuedBps);

    const reserve = facts.reserves?.find((r) => r.address === token);
    if (!reserve || reserve.enabled === null || reserve.utilisation7 === null || reserve.cashAtoms === null
      || reserve.suppliedAtoms === null || reserve.borrowedAtoms === null) {
      refuse("UNREADABLE");
    } else {
      if (!reserve.enabled) refuse("COIN_OFF");
      const lent = Number(reserve.utilisation7 / 1000n);
      if (lent > POOL_LIMITS.warnLentBps) warnings.add("MOSTLY_LENT");
      if (lent > POOL_LIMITS.maxLentBps) refuse("TOO_LENT", lent > POOL_LIMITS.leaveLentBps);
      // An honest pool holds or has lent all it owes its suppliers. A thousand atoms allows for its rounding.
      if (reserve.suppliedAtoms > reserve.cashAtoms + reserve.borrowedAtoms + 1000n) refuse("BOOKS_SHORT", true);
    }
    // A supplier's money depends on every coin in the pool, since any of them may be what a borrower puts up.
    for (const coin of facts.reserves ?? []) {
      if (coin.oraclePriceAtoms === null || coin.oraclePriceAtoms <= 0n || coin.oracleFeedTime === null || coin.ledgerTime === null) {
        refuse("NO_PRICE");
      } else if (coin.ledgerTime - coin.oracleFeedTime > POOL_LIMITS.maxPriceAgeSecs) refuse("NO_PRICE", true);
    }
  }
  const leave = [...refused.values()].includes(true);
  return {
    pool: pin.address, token, refusals: [...refused.keys()], warnings: [...warnings],
    verdict: leave ? "LEAVE" : refused.size ? "NO_NEW" : "OK",
  };
}

/**
 * Reads a pool and judges it. Nothing new goes into a pool that is not on the build's list; what is there can still come
 * back. Only supply asks this. Nothing on the way out does.
 */
export async function reviewPool(client: ChainClient, pool: string, token: string): Promise<PoolReview> {
  const pin = lendingPool(pool);
  if (!pin) return { pool, token, verdict: "NO_NEW", refusals: ["NOT_LISTED"], warnings: [] };
  const [facts, listed, list, oracle] = await Promise.all([
    readBlendPoolFacts(client, { pool: pin }),
    readContract(client, pin.deployment.factory.address, "is_pool", [addressVal(pool)]).catch(() => null),
    readContract(client, pool, "get_reserve_list").catch(() => null),
    readContractIdentity(client, pin.oracle.address).catch(() => null),
  ]);
  const review = judgePool(pin, token, facts);
  const extra: PoolRefusal[] = [];
  if (listed === null || list === null || oracle === null || facts.codeHash === null) extra.push("UNREADABLE");
  if (listed && listed.value !== true) extra.push("NOT_FROM_FACTORY");
  if (list && (!Array.isArray(list.value) || list.value.join() !== pin.reserves.map((r) => r.address).join())) extra.push("COINS_CHANGED");
  if (oracle && oracle.wasmHash !== pin.oracle.wasmHash) extra.push("PRICE_SOURCE_CHANGED");
  if (!extra.length) return review;
  return {
    ...review, refusals: [...new Set([...review.refusals, ...extra])],
    verdict: review.verdict === "LEAVE" || extra.some((why) => why !== "UNREADABLE") ? "LEAVE" : "NO_NEW",
  };
}

/** The code of every listed pool that can be read and still runs the listed code: what new rules may name. */
export async function reviewedPoolCodes(client: ChainClient, reviewed: readonly ReviewedPool[] = REVIEWED_POOLS) {
  const seen = await Promise.all(reviewed.map(async ({ pool, codeHash, coins }) => {
    const code = (await readContractIdentity(client, pool).catch(() => null))?.wasmHash;
    return code === codeHash ? { protocol: "blend", pool, wasmHash: code, asset: coins[0]! } : null;
  }));
  return seen.filter((p) => p !== null);
}

/** New rules run for this long, so that everybody has time to sign. */
const DRAFT_APPROVAL_DAYS = 8;

/**
 * The rules in force, changed only so that the agent may spread each coin it lends over two pools: a request for
 * `propose`, which everybody then signs. A pool already named stays, so money in it can still be brought back, and its
 * limit is never raised past what was signed. NOTHING when no coin has room for another pool; TOO_LITTLE_ROOM when the
 * signed limit of a pool is below an even share, so that two could not take what the group lends.
 */
export function splitDraft(active: AssetTermsDto, reviewed: AssetReviewedPools, now: number): ProposeAssetTermsRequest | "NOTHING" | "TOO_LITTLE_ROOM" {
  const days = (at: string) => Math.min(366, Math.max(1, Math.ceil((Date.parse(at) - now) / 86_400_000)));
  const lends = (["USDC", "XLM"] as const).filter((asset) => BigInt(active.limits[asset].maxActionAtoms) > 0n);
  let added = false;
  let narrow = false;
  const pools = (["USDC", "XLM"] as const).flatMap((asset) => {
    const named = active.pools.filter((p) => p.asset === asset);
    const usable = lends.includes(asset) ? (reviewed.coins.find((c) => c.asset === asset)?.pools ?? [])
      .filter((p) => p.takesDeposits === true && !named.some((n) => n.pool === p.pool)) : [];
    const more = usable.slice(0, Math.max(0, 2 - named.length));
    if (!more.length || named.length + more.length < 2) return named.map(({ pool, maxExposureBps }) => ({ pool, asset, maxExposureBps }));
    added = true;
    const even = Math.ceil((10_000 - active.limits[asset].minLiquidBps) / 2);
    // A little over half, so that interest alone never puts a pool past its limit.
    const cap = Math.min(10_000, even + 500);
    if (named.some((n) => n.maxExposureBps < even)) narrow = true;
    return [
      ...named.map(({ pool, maxExposureBps }) => ({ pool, asset, maxExposureBps: Math.min(maxExposureBps, cap) })),
      ...more.map(({ pool }) => ({ pool, asset, maxExposureBps: cap })),
    ];
  });
  if (!added) return "NOTHING";
  if (narrow) return "TOO_LITTLE_ROOM";
  const limits = Object.fromEntries((["USDC", "XLM"] as const)
    .filter((asset) => Object.values(active.limits[asset]).some((v) => Number(v) > 0))
    .map((asset) => [asset, active.limits[asset]]));
  const expiresDays = days(active.expiresAt);
  return {
    memberIds: active.members.flatMap((m) => (m.userId ? [m.userId] : [])),
    limits, pools, periodSeconds: active.periodSeconds, approvalDays: DRAFT_APPROVAL_DAYS, expiresDays,
    agentExpiresDays: Math.min(expiresDays, days(active.agentExpiresAt)),
    ...(active.expensePayee ? { expensePayee: active.expensePayee } : {}),
    ...(active.price ? { price: active.price } : {}),
    ...(active.termsText && active.termsText !== NO_TERMS_TEXT ? { termsText: active.termsText } : {}),
  };
}

/**
 * Refuses a pool that is not on the list for this coin, and one named with other code than the list holds. It says
 * nothing about the chain: `verifyPools` does.
 */
export function requireReviewed(reviewed: readonly ReviewedPool[], pools: readonly { pool: string; token: string; wasmHash?: string }[]): void {
  for (const { pool, token, wasmHash } of pools) {
    const found = reviewed.find((r) => r.pool === pool && r.coins.includes(token));
    const refused = !found ? ASSET_REFUSALS.poolUnreviewed : wasmHash !== undefined && wasmHash !== found.codeHash ? ASSET_REFUSALS.poolCode : null;
    if (refused) throw new Refusal(refused.code, { field: refused.field });
  }
}

/**
 * Whether the pool takes new money of this coin now: the review above for a listed pool, the pool's own state for any
 * other. How much of the coin is lent out closes nothing here, since rules may still name such a pool and money can still
 * be brought back from it; the free cash is said beside it, and the agent's own review puts nothing new in (`reviewPool`).
 */
async function takes(client: ChainClient, pool: string, token: string): Promise<boolean> {
  if (lendingPool(pool)) {
    const review = await reviewPool(client, pool, token);
    const closed = review.refusals.filter((why) => why !== "TOO_LENT");
    if (closed.length && closed.every((why) => why === "UNREADABLE")) throw new Error("unreadable");
    return closed.length === 0;
  }
  const [standing, reserve] = await Promise.all([readPoolOpen(client, pool), readContract(client, pool, "get_reserve", [addressVal(token)])]);
  return standing.open && (reserve.value as { config?: { enabled?: unknown } } | undefined)?.config?.enabled === true;
}

export async function readReviewedPools<A extends string>(
  client: ChainClient, coins: readonly { asset: A; token: string }[], takesDeposits: typeof takes = takes,
  reviewed: readonly ReviewedPool[] = REVIEWED_POOLS,
) {
  return Promise.all(coins.map(async ({ asset, token }) => ({
    asset,
    pools: (await Promise.all(reviewed.filter((r) => r.coins.includes(token)).map(async ({ pool, name, codeHash }) => {
      const code = (await readContractIdentity(client, pool)).wasmHash;
      if (code !== codeHash) return null;
      return { pool, name, coin: token, codeHash: code, takesDeposits: await takesDeposits(client, pool, token).catch(() => null) };
    }))).filter((p) => p !== null),
  })));
}
