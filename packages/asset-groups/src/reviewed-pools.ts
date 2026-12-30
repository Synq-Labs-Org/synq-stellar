/**
 * The lending pools this build has reviewed, for a person to pick instead of pasting an address. Never a pool only
 * because a market lists it: the list is the build's own, and a pool on it is offered only while it runs the pinned code.
 */
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { ASSET_REFUSALS } from "@sync-stellar/schemas";
import { BLEND_POOL, BLEND_RESERVES, readPoolOpen } from "@sync-stellar/plugin-blend";
import { addressVal } from "./chain.ts";
import { PINNED_POOL_CODE } from "./pinned.ts";

export interface ReviewedPool { readonly pool: string; readonly name: string; readonly coins: readonly string[]; readonly codeHash: string }

export const REVIEWED_POOLS: readonly ReviewedPool[] = [
  { pool: BLEND_POOL.address, name: "Blend lending pool", coins: BLEND_RESERVES.map((r) => r.address as string), codeHash: PINNED_POOL_CODE },
];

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

/** Whether new money of this coin goes in now: the pool's status and backstop, and the coin still enabled in it. */
async function takes(client: ChainClient, pool: string, token: string): Promise<boolean> {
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
