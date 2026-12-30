/** Activity: what happened. */
import { Failure, Notice } from "../../ui/components.tsx";
import { Activity } from "../Activity.tsx";
import { useGroupPage } from "./context.ts";
import { OrbSlot } from "./orb.tsx";
import { StartStep } from "./start/StartStep.tsx";

export function ActivityTab() {
  const { groupId, events, names, stream, asset, detail } = useGroupPage();
  return (
    <>
      <h2 className="sr-only">Activity</h2>
      {stream === "reconnecting" && <Notice tone="warn">Live updates are interrupted. What you see may be out of date.</Notice>}
      <Failure error={detail.error} what="Group" />
      {asset.group && <OrbSlot size="small" />}
      <StartStep />
      <Activity groupId={groupId} events={events} names={names} stream={stream} />
    </>
  );
}
