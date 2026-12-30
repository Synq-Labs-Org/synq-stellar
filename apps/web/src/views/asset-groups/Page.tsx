/**
 * Which kind of group this is, and which of a coin group's pages an address asks for. The pages themselves belong to the
 * tabs: money and adding to it in `group/MoneyTab.tsx`, the rules in `group/DecisionsTab.tsx`.
 */
import { useState } from "react";
import type { AssetGroupDto } from "@sync-stellar/schemas";
import { useResource } from "../../lib/hooks.ts";
import type { Mode } from "../../lib/asset-groups.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import { isAssetGroup, rememberAssetGroup } from "../../lib/asset-groups-known.ts";
import { knowSetUpMode } from "../../lib/group-look.ts";
import type { Names } from "../../types.ts";
import { DecisionsAsset } from "../group/DecisionsTab.tsx";
import { MoneyAsset } from "../group/MoneyTab.tsx";
import { EnsureGroupReads } from "../group/reads.tsx";
import type { Person } from "./Rules.tsx";

export type Part = "money" | "add" | "rules";
/** Which of these pages stands in for a section of the group. Chat, activity and members stay as they are. */
export const assetPart = (tab: string): Part | null => (["chat", "activity", "members"].includes(tab) ? null
  : tab === "funding" ? "add" : ["mandate", "preferences", "moves", "strategies"].includes(tab) ? "rules" : "money");

/**
 * Whether this group holds USDC, XLM or both, and its contracts. An old group, or a server without these groups, gives
 * neither `group` nor `unread`, and its own pages are shown. A group seen as one of these is never shown as an old one
 * just because a read failed.
 */
export function useAssetGroup(groupId: string, section = ""): { group: AssetGroupDto | null; notStarted: boolean; /** The server says no contracts were started. */ unmade: boolean; reading: boolean; unread: unknown; reload: () => void } {
  const [every, setEvery] = useState<number | undefined>(undefined);
  const read = useResource(`asset-group:${groupId}`, async (signal) => {
    const group = await assetApi("assetGroup", { params: { id: groupId }, signal });
    // Another member may set the contracts up while this page is open, which changes what kind of group it is.
    setEvery(group.status === "PENDING" ? 5000 : group.status === "NOT_STARTED" ? 15_000 : undefined);
    if (group.mode) { rememberAssetGroup(groupId); knowSetUpMode(groupId, group.mode as Mode); }
    return group;
  }, every, section);
  return {
    // Until the first answer says what kind of group it is, neither kind of page is shown.
    group: read.data?.mode ? read.data : null, notStarted: read.data?.status === "NOT_STARTED" && read.data.newDepositsEnabled, unmade: read.data?.status === "NOT_STARTED", reading: read.loading && !read.data && !read.error,
    unread: read.error && isAssetGroup(groupId) ? read.error : null, reload: read.reload,
  };
}

export interface AssetPageProps {
  groupId: string; group: AssetGroupDto; name: string; people: readonly Person[]; me: string; names: Names; onSetUp: () => void;
}

export function AssetGroupPage({ part, ...props }: AssetPageProps & { part: Part }) {
  return (
    <EnsureGroupReads groupId={props.groupId}>
      {part === "rules" ? <DecisionsAsset {...props} /> : <MoneyAsset {...props} part={part} />}
    </EnsureGroupReads>
  );
}
