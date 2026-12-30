/**
 * Setting the contracts up, held above the steps so that it survives the change from "not set up" to "setting up". The
 * founders are the members the maker said yes to; the server refuses if the members are not exactly those.
 */
import { useEffect, useRef, useState } from "react";
import { api } from "../../../lib/api.ts";
import { useAction, useResource } from "../../../lib/hooks.ts";
import type { Mode } from "../../../lib/asset-groups.ts";
import { assetApi } from "../../../lib/asset-groups-api.ts";
import { rememberAssetGroup } from "../../../lib/asset-groups-known.ts";
import { chooseAssetGroup } from "../../../lib/asset-groups-setup.ts";
import { rememberGroups } from "../../../lib/group-look.ts";
import type { Member } from "../../../types.ts";
import { useGroupPage } from "../context.ts";

/** After this long "Setting up" says that it is slow and offers to look again. */
const SLOW_MS = 20_000;

export function useSetUp(watching: boolean) {
  const { groupId, choice, people, asset, members: known } = useGroupPage();
  // Read here and often while the maker looks: the list is what they are agreeing to.
  const detail = useResource(`setup-members:${groupId}:${watching}`, (signal) => (watching ? api("getGroup", { params: { id: groupId }, signal }) : Promise.resolve(null)), watching ? 5000 : undefined);
  const members: readonly Member[] = detail.data?.members ?? (watching ? [] : known);
  const invited = people?.data?.sentInvitations.filter((i) => i.groupId === groupId && !members.some((m) => m.userId === i.person.userId)) ?? [];
  const without = members.filter((m) => !m.smartAccount);
  const shown = members.map((m) => m.userId).sort().join();
  /** The list the maker said is everyone, and whether they chose to leave the invited behind. */
  const [confirmed, setConfirmed] = useState<string | null>(null);

  // Until the reader picks here, what was chosen before shows, however late it is read.
  const [picked, setPicked] = useState<{ mode: Mode; priced: boolean } | null>(null);
  const mode = picked?.mode ?? choice?.mode ?? (asset.group?.mode as Mode | null | undefined) ?? null;
  const priced = picked?.priced ?? choice?.priced ?? false;
  const [unstored, setUnstored] = useState<unknown>(null);
  /** One change at a time, in the order picked, so that the last pick is the one kept. */
  const storing = useRef<Promise<unknown>>(Promise.resolve());
  const last = useRef<Mode | null>(null);
  const stored = detail.data?.group.holds ?? null;
  const choose = (next: Mode, nextPriced: boolean) => {
    setPicked({ mode: next, priced: nextPriced });
    chooseAssetGroup(groupId, { mode: next, ...(next === "MIXED" && nextPriced ? { priced: true } : {}) });
    // A group made with a choice keeps it on the server, where every member's colour comes from.
    if (!stored || (last.current ?? stored) === next) return;
    last.current = next;
    setUnstored(null);
    storing.current = storing.current.then(() => api("setGroupHolds", { params: { id: groupId }, body: { holds: next }, key: crypto.randomUUID() }))
      .then(() => rememberGroups([{ id: groupId, holds: next }]), (error: unknown) => { last.current = null; setUnstored(error); })
      .finally(() => detail.reload());
  };

  const action = useAction();
  /** The server took it, and the group has not been read again yet. */
  const [sent, setSent] = useState(false);
  /** A new group's contracts, or, with `resume`, the rest of a set-up that began. */
  const start = (resume = false) => {
    const group = asset.group;
    if (!resume && (!mode || confirmed !== shown)) return;
    const body = resume && group
      ? { mode: group.mode as Mode, ...(group.pricedDepositDeployed ? { allowPricedDeposit: true } : {}) }
      : { mode: mode!, founderIds: members.map((m) => m.userId), ...(mode === "MIXED" && priced ? { allowPricedDeposit: true } : {}) };
    void action.run(body, async (key) => {
      await assetApi("createAssetGroup", { params: { id: groupId }, body, key });
      rememberAssetGroup(groupId);
      chooseAssetGroup(groupId, null);
      setSent(true);
    }).then(() => { asset.reload(); detail.reload(); });
  };

  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!action.busy) return;
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, [action.busy]);

  return { detail, members, invited, without, shown, confirmed, setConfirmed, mode, priced, choose, unstored, action, start, slow, sent };
}
export type SetUpState = ReturnType<typeof useSetUp>;
