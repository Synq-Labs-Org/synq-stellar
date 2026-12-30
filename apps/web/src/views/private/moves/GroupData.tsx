/** What the private screens read about a group. What has not been read is null, never zero. */
import { api } from "../../../lib/api.ts";
import { assetApi } from "../../../lib/asset-groups-api.ts";
import { useGroupLook } from "../../../lib/group-look.ts";
import { useResource } from "../../../lib/hooks.ts";
import { Orb } from "../../../ui/Orb.tsx";
import { usePresent } from "../context.ts";
import type { End } from "../parts/Move.tsx";
import { useAccount } from "../parts/use.ts";

export function useGroupFacts(groupId: string) {
  const params = { id: groupId };
  const detail = useResource(`pv-group:${groupId}`, (signal) => api("getGroup", { params, signal }), 30_000);
  const asset = useResource(`pv-asset:${groupId}`, (signal) => assetApi("assetGroup", { params, signal }), 30_000);
  const balances = useResource(`pv-balances:${groupId}`, (signal) => assetApi("assetBalances", { params, signal }), 10_000);
  const terms = useResource(`pv-terms:${groupId}`, (signal) => assetApi("assetTerms", { params, signal }), 6000);
  const account = useAccount();
  const userId = useResource("pv-me", (signal) => api("me", { signal })).data?.userId ?? null;
  const name = detail.data?.group.name ?? "The group";
  const members = detail.data?.members ?? [];
  /** The address this group knows the reader by. */
  const mine = userId ? members.find((m) => m.userId === userId)?.smartAccount ?? null : null;
  const me = balances.data ? { shares: BigInt(balances.data.me.sharesAtoms), xlm: BigInt(balances.data.me.claim.xlmAtoms) } : null;
  return { name, members, mine, detail, asset, balances, terms, me, account, mixed: !!asset.data?.mode && asset.data.mode !== "XLM_ONLY" };
}
export type GroupFacts = ReturnType<typeof useGroupFacts>;

export function useGroupEnd(groupId: string, name: string, dir: End["dir"], seen: End["seen"] = "hidden"): End {
  const look = useGroupLook(groupId);
  return {
    art: <Orb look={look} size={90} />, name, sub: "Group", dir, seen,
    ...(seen === "hidden" ? { label: "Outsiders don't see it's you" } : {}),
  };
}

/** The address a group knows this person by, when it is not their own account: a private one. */
export const privateAddress = (member: string | null | undefined, account: string | null): string | null =>
  member && account && member !== account ? member : null;

/** True where the group knows the reader by a private address. False until that is known. */
export function usePrivateMember(member: string): boolean {
  const present = usePresent();
  const found = useResource(`pv-own-account:${!!present}`, async (signal) => (present ? (await api("myBalances", { signal })).account?.address ?? null : null));
  return privateAddress(member, found.data ?? null) !== null;
}
