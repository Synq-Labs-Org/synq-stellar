/**
 * Money, Decisions and Strategies while the group is not open yet: from the group being made to the first money. The
 * same place also serves Members and Activity, as a short strip above their own page (StartStep).
 */
import { GroupJoinPrivately } from "../../private/moves/GroupRoute.tsx";
import { useGroupPage } from "../context.ts";
import { Gathering } from "./Gathering.tsx";
import { Opening } from "./Opening.tsx";
import { useSetUp } from "./setUp.ts";
import { useStep } from "./flow.tsx";
import "./start.css";

export const NOT_SET_UP = "Not set up yet. Its maker sets it up once everyone has joined.";

export function Start({ strip = false, onSheet }: { strip?: boolean; onSheet?: (open: boolean) => void }) {
  const { groupId, tab, asset, isCreator } = useGroupPage();
  const { step } = useStep(groupId, tab);
  // Held here, so that a set-up that was sent is not forgotten when the group turns from "not set up" to "setting up".
  const setup = useSetUp(isCreator && !asset.group && step !== null);
  if (asset.group) return <Opening group={asset.group} setup={setup} strip={strip} onSheet={onSheet} />;
  if (asset.unread || asset.reading) {
    return strip ? null : (
      <div className="start-tab">
        {asset.reading ? <p className="muted" role="status">Reading the group…</p> : <>
          <p>The group cannot be read just now. Money is not lost.</p>
          <button type="button" onClick={asset.reload}>Try again</button>
        </>}
      </div>
    );
  }
  return <Gathering setup={setup} strip={strip} />;
}

export function GettingStarted() {
  const { groupId, members, me } = useGroupPage();
  return <><Start /><GroupJoinPrivately groupId={groupId} member={members.find((m) => m.userId === me)?.smartAccount ?? ""} /></>;
}
