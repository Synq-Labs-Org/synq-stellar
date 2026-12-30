/** Directly or privately: the two ways money goes into a group. */
import { api } from "../../../lib/api.ts";
import { assetApi } from "../../../lib/asset-groups-api.ts";
import { useGroupMode } from "../../../lib/group-look.ts";
import { useResource } from "../../../lib/hooks.ts";
import { usePresent } from "../context.ts";
import { amountWords } from "../format.ts";
import { to } from "../route.ts";
import { privateAddress } from "./GroupData.tsx";
import "../private-moves.css";

export function GroupRoute({ on, onPick, direct = true, hidden = true }: {
  on: "direct" | "private"; onPick: (route: "direct" | "private") => void;
  /** False: the group knows this person by a private address, so their account cannot add. */
  direct?: boolean;
  /** False: the group holds other coins too, where private money does not work. */
  hidden?: boolean;
}) {
  return (
    <div className="pv-route" role="group" aria-label="How to add">
      <button type="button" aria-pressed={on === "direct"} disabled={!direct} onClick={() => onPick("direct")}>
        <b>Directly</b><small>{direct ? "Anyone sees your account add it." : "The group knows you by your private address."}</small>
      </button>
      <button type="button" aria-pressed={on === "private"} disabled={!hidden} onClick={() => onPick("private")}>
        <b>Privately</b><small>{hidden ? "Outsiders don't see it's you. The group and Sync do." : "Only for groups that hold XLM alone."}</small>
      </button>
    </div>
  );
}

/** On a group's own Add money sheet: there only where this server has private money. */
export function GroupRouteOnSheet({ groupId, mixed }: { groupId: string; mixed: boolean }) {
  if (!usePresent()) return null;
  return <GroupRoute on="direct" hidden={!mixed} onPick={(route) => { if (route === "private") location.hash = `#/wallet/private/group/${groupId}/add`; }} />;
}

/**
 * Under getting started, before the group has rules: an XLM group can be joined under a private address now, so that the
 * first rules name it. Once joined, the reader's private part stands there instead. Nothing until that is known.
 */
export function GroupJoinPrivately({ groupId, member }: { groupId: string; member: string }) {
  const mode = useGroupMode(groupId);
  const present = !!usePresent();
  const shown = present && mode === "XLM_ONLY";
  const account = useResource(`pv-own-account:${shown}`, async (signal) => (shown ? (await api("myBalances", { signal })).account?.address ?? null : null));
  const hidden = !!privateAddress(member, account.data);
  const part = useResource(`pv-join-part:${hidden}`, async (signal) => (hidden ? (await assetApi("assetBalances", { params: { id: groupId }, signal })).me.claim.xlmAtoms : null), 10_000);
  if (!shown || account.data === null) return null;
  return (
    <p className="pv-join">
      {hidden
        ? <a href={to("group", groupId)}>Your private part{part.data === null ? "" : `: ${amountWords(part.data, 1)}`}</a>
        : <a href={to("group", groupId, "add")}>Join privately</a>}
    </p>
  );
}
