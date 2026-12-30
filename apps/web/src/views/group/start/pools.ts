/**
 * Lending pools the server has reviewed, offered filled in. It only reads what the server sends; where it sends none, the
 * address is pasted. Whatever is chosen is checked again against the signed bytes before anyone signs it.
 */
import { assetApi } from "../../../lib/asset-groups-api.ts";
import { useResource } from "../../../lib/hooks.ts";
import { isAddress } from "../../../lib/asset-groups-params.ts";
import { contractFacts } from "../../../lib/chain-read.ts";

/**
 * The code of the one lending pool Sync has reviewed, fixed in this build; the server's own check holds pools to the same
 * (plugins/blend/src/pins.ts, and a test compares the two).
 */
export const REVIEWED_POOL_CODE = "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e";

export type CodeCheck = "reading" | "unread" | "reviewed" | "other";

/** Reads from the ledger what code each of these pools runs, and compares it with the reviewed one. */
export function usePoolCode(addresses: readonly string[]): { of: (address: string) => CodeCheck; again: () => void } {
  const wanted = [...addresses].sort().join();
  const read = useResource(`pool-code:${wanted}`, async () => (wanted ? await contractFacts(wanted.split(",")) : null));
  return {
    of: (address) => {
      const code = read.data?.get(address)?.code;
      return code ? (code === REVIEWED_POOL_CODE ? "reviewed" : "other") : read.error ? "unread" : "reading";
    },
    again: read.reload,
  };
}

export interface KnownPool { address: string; name: string }

/** The pools for lending USDC: Sync's own reviewed list, less any that says it takes no deposits now. */
export function useKnownPools(groupId: string, wanted: boolean): KnownPool[] {
  const read = useResource(`known-pools:${groupId}:${wanted}`, async (signal) => (wanted ? await assetApi("assetReviewedPools", { params: { id: groupId }, signal }) : null));
  return (read.data?.coins.find((c) => c.asset === "USDC")?.pools ?? []).flatMap((p) => (p.takesDeposits !== false && isAddress(p.pool)
    ? [{ address: p.pool, name: p.name }] : []));
}
