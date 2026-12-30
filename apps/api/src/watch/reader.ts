/** The watch's own reads of the test network: the group's contracts and, to confirm, the lending pool. */
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { chainReads, INTERFACE_VERSION, poolValue, readReserve, type AssetGroup } from "@sync-stellar/asset-groups";
import type { GroupReading, PoolNow, WatchChain } from "./types.ts";

/** Answers of one look may be this many ledgers apart. Further, and they may describe two different moments. */
const SPREAD = 4;
/**
 * How long a matching contract code hash is trusted in `group()` reads. The confirming `pool()` read never uses this
 * cache, so the recorder + confirm path still sees a changed pool code hash on the next round (~2 min).
 */
export const DEFAULT_CODE_CACHE_MS = 5 * 60_000;

export interface WatchReaderOptions {
  readonly codeCacheMs?: number;
  readonly now?: () => number;
}

export function rpcWatchChain(
  client: ChainClient, reviewed: readonly { pool: string; codeHash: string }[], options: WatchReaderOptions = {},
): WatchChain {
  const codeCacheMs = options.codeCacheMs ?? DEFAULT_CODE_CACHE_MS;
  const now = options.now ?? Date.now;
  // Verified matching wasm hashes only: address -> { hash, fromMs, untilMs }. Mismatches and errors are never cached.
  const verifiedCode = new Map<string, { hash: string; fromMs: number; untilMs: number }>();

  async function codeMatches(address: string, expected: string): Promise<boolean> {
    const at = now();
    const hit = verifiedCode.get(address);
    if (hit && hit.hash === expected && at >= hit.fromMs && at < hit.untilMs) return true;
    const found = (await readContractIdentity(client, address)).wasmHash;
    if (found === expected) {
      if (codeCacheMs > 0) verifiedCode.set(address, { hash: expected, fromMs: at, untilMs: at + codeCacheMs });
      return true;
    }
    verifiedCode.delete(address);
    return false;
  }

  const latest = async () => {
    const found = await (await client.rpc()).getLatestLedger();
    const closeSecs = Number((found as { closeTime?: unknown }).closeTime);
    if (!Number.isSafeInteger(closeSecs) || closeSecs <= 0) throw new Error("no close time");
    return { ledger: found.sequence, closeSecs };
  };

  async function group(g: AssetGroup): Promise<GroupReading> {
    const before = await latest();
    const { mandate, vault } = g.addresses;
    if (g.interfaceVersion !== INTERFACE_VERSION) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "code" });
    for (const role of ["mandate", "vault"] as const) {
      if (!(await codeMatches(g.addresses[role], g.hashes[role]))) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "code" });
    }
    const [active, proposal, book, pools] = await Promise.all([
      chainReads.readActive(client, mandate), chainReads.readProposal(client, mandate),
      chainReads.readBook(client, vault), chainReads.readPools(client, vault),
    ]);
    const valuation = book.totalShares > 0n ? await chainReads.readValuation(client, vault) : null;
    const positions = await Promise.all(pools.map(async ({ pool, asset }) => {
      const known = reviewed.find((r) => r.pool === pool);
      // Code nobody reviewed may mean anything by the same names, so no figure is read from it.
      if (!known || !(await codeMatches(pool, known.codeHash))) return { pool, asset, part: null, ledgers: [] };
      const { figures, ledgers } = await readReserve(client, vault, pool, asset === 0 ? g.usdc : g.xlm);
      return { pool, asset, part: figures ? poolValue(figures) : null, ledgers };
    }));
    const after = await latest();
    const seen = [before.ledger, after.ledger, ...(valuation ? [valuation.ledger] : []), ...positions.flatMap((p) => p.ledgers)];
    if (Math.max(...seen) - Math.min(...seen) > SPREAD) throw new Error("answers from ledgers too far apart");
    return {
      // The older of the two ends, so that nothing is taken for newer than it is.
      ledger: before.ledger,
      closeSecs: before.closeSecs,
      active: active && {
        hash: active.hash, paused: active.paused, agentRevoked: active.agentRevoked,
        expiresAt: Number(active.params.expiresAt), agentExpiresAt: Number(active.params.agentExpiresAt),
        reserveBps: [active.params.assets[0].minLiquidBps, active.params.assets[1].minLiquidBps],
        pools: active.params.pools.map((p) => ({ pool: p.pool, asset: p.asset })),
      },
      proposal: proposal && { hash: proposal.hash, deadline: Number(proposal.params.approvalDeadline) },
      totalShares: book.totalShares,
      free: book.free,
      earmarked: book.earmarked,
      held: valuation?.held ?? [0n, 0n],
      positions: positions.map(({ pool, asset, part }) => ({ pool, asset, part })),
    };
  }

  async function pool(address: string, coins: readonly string[]): Promise<PoolNow> {
    // Always read fresh: this call confirms what the recorder reported.
    const codeHash = (await readContractIdentity(client, address)).wasmHash ?? "";
    const expected = reviewed.find((r) => r.pool === address)?.codeHash;
    if (expected !== codeHash) {
      verifiedCode.delete(address);
      return { codeHash, status: null, enabled: {} };
    }
    if (codeCacheMs > 0) {
      const at = now();
      verifiedCode.set(address, { hash: codeHash, fromMs: at, untilMs: at + codeCacheMs });
    }
    const config = (await readContract(client, address, "get_config")).value as { status?: unknown } | null;
    const enabled = await Promise.all(coins.map(async (coin) => {
      const reserve = (await readContract(client, address, "get_reserve", [chainReads.addressVal(coin)])).value as
        { config?: { enabled?: unknown } } | null;
      return [coin, typeof reserve?.config?.enabled === "boolean" ? reserve.config.enabled : null] as const;
    }));
    return { codeHash, status: typeof config?.status === "number" ? config.status : null, enabled: Object.fromEntries(enabled) };
  }

  return { latest, group, pool };
}
