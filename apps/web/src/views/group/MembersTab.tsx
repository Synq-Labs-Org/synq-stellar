/** Members: who is in, and what part each holds. */
import { Failure, Notice } from "../../ui/components.tsx";
import { Members } from "../Members.tsx";
import { CoinMembers } from "../members-tab/CoinMembers.tsx";
import { useGroupPage } from "./context.ts";
import { OrbSlot } from "./orb.tsx";
import { StartStep } from "./start/StartStep.tsx";

export function MembersTab() {
  const { groupId, me, members, names, events, people, isCreator, detail, asset, held, stream } = useGroupPage();
  // A group that has not been read has no count of members, not a count of none.
  const list = !detail.data
    ? detail.loading && <p className="pad muted" role="status">Reading the members…</p>
    : asset.group
      ? <CoinMembers groupId={groupId} group={asset.group} me={me} members={members} names={names} events={events} isCreator={isCreator} people={people} />
      : <Members groupId={groupId} members={members} isCreator={isCreator} people={people} me={me} events={events}
          money={asset.reading ? "reading" : asset.unread ? "unread" : held ? "none" : "vault"} />;
  return (
    <>
      {stream === "reconnecting" && <Notice tone="warn">Live updates are interrupted. What you see may be out of date.</Notice>}
      <Failure error={detail.error} what="Group" />
      {asset.group && <OrbSlot size="small" />}
      <StartStep />
      {list}
    </>
  );
}
