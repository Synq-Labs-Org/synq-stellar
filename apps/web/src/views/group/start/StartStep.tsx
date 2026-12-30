/** What getting started adds to Activity and Members, which belong to their own tabs: the step and the one thing to do. */
import { useState } from "react";
import { beforeOpen } from "../../../lib/group-stage.ts";
import { useGroupPage } from "../context.ts";
import { useGroupStage } from "../stage.ts";
import { useStep } from "./flow.tsx";
import { Start } from "./GettingStarted.tsx";
import "./start.css";

export function StartStep() {
  const { groupId, tab, asset, isCreator, held, choice } = useGroupPage();
  const { phase } = useGroupStage();
  const { step } = useStep(groupId, tab);
  // A sheet that is open over the group stays until it is closed, to say what became of what it was about.
  const [sheet, setSheet] = useState(false);
  if (tab !== "members" && tab !== "activity") return null;
  // A group of the earlier kind that was never made to hold coins is only offered it on Members, to its maker.
  const earlier = !asset.group && asset.notStarted && !held && choice === null;
  const starting = asset.group ? beforeOpen(phase) : asset.notStarted && (!earlier || (isCreator && tab === "members"));
  // Once the steps are on screen they stay until they are closed, also after the group has opened.
  return starting || step !== null || sheet ? <Start strip onSheet={setSheet} /> : null;
}
