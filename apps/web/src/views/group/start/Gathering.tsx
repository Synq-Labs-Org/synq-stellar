/** Not set up yet: who is coming, what the group will hold, and the set-up itself. */
import { coinsOf } from "../../../lib/asset-groups.ts";
import { LockStep, WhoStep } from "../../asset-groups/SetUp.tsx";
import { Pill } from "../../../ui/components.tsx";
import { useGroupPage } from "../context.ts";
import { Overlay, useStep } from "./flow.tsx";
import { MakingStep } from "./Opening.tsx";
import type { SetUpState } from "./setUp.ts";
import { TabStart } from "./tab.tsx";

export function Gathering({ setup, strip }: { setup: SetUpState; strip: boolean }) {
  const { groupId, tab, isCreator, members, names, held, asset } = useGroupPage();
  const { step, go, close } = useStep(groupId, tab);
  const maker = members.find((m) => m.role === "CREATOR");
  const open = step !== null && isCreator && asset.notStarted;
  const making = setup.action.busy || (setup.action.error === null && setup.sent);
  // Leaving out the confirmation, such as after a reload, asks who is here again.
  const at = step === "lock" && setup.confirmed === setup.shown && setup.shown ? "lock" : "who";
  const mine = setup.mode ? coinsOf(setup.mode) : null;

  return (
    <>
      <TabStart strip={strip} mark={0} phase="gathering" coins={mine}>
        {isCreator ? (
          // A group of the earlier kind that was never made to hold coins is offered it, quietly.
          strip && !held && !setup.mode
            ? <button type="button" onClick={() => go("who")}>Set this group up to hold USDC, XLM or both</button>
            : <Pill kind="pri" onClick={() => go("who")}>Set up the group</Pill>
        ) : <p className="start-wait">{maker ? <bdi>{names(maker.userId)}</bdi> : "Its maker"} sets it up when everyone is in</p>}
      </TabStart>
      {open && (
        <Overlay label={making ? "Setting up" : at === "who" ? "Is everyone here?" : "Ready to lock in?"}
          onClose={close} onBack={making ? undefined : at === "who" ? close : () => go("who")}>
          {making ? <MakingStep slow={setup.slow} busy onCheck={() => {}} error={null} />
            : at === "who" ? <WhoStep setup={setup} onYes={() => go("lock")} />
              : <LockStep setup={setup} onSetUp={() => setup.start()} />}
        </Overlay>
      )}
    </>
  );
}
