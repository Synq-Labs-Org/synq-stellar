/** The map's money with each lending pool on its own. It only reads; where a read fails the map stays as it was. */
import type { AssetGroupDto } from "@sync-stellar/schemas";
import { assetApi } from "../../../lib/asset-groups-api.ts";
import { useResource } from "../../../lib/hooks.ts";
import type { Money } from "../money.tsx";
import { withPools } from "./words.ts";

export function usePoolPlaces(group: AssetGroupDto | null, money: Money, groupId: string, now: number): Money {
  const ready = group?.status === "READY";
  const params = { id: groupId };
  const off = async () => null;
  const terms = useResource(`pool-terms:${groupId}:${ready}`, ready ? (signal) => assetApi("assetTerms", { params, signal }) : off, ready ? 15_000 : undefined);
  // Asked only where there is a pool to show, or where the balances could not be read and a pool may be why.
  const lends = ready && (!!terms.data?.active?.pools.length || money.status === "unread" || money.places.some((p) => p.key.endsWith("-pools")));
  const facts = useResource(`pool-places:${groupId}:${lends}`, lends ? (signal) => assetApi("assetPoolFacts", { params, signal }) : off, lends ? 15_000 : undefined);
  if (!ready) return money;
  return withPools({ money, facts: facts.error === null ? facts.data : null, terms: terms.data, groupId, now, ...(group.mode ? { mode: group.mode } : {}) });
}
