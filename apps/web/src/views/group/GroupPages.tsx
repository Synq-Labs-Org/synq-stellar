/** Which of the five tabs' pages an address shows, and getting started while the group is not open. */
import { useState, useSyncExternalStore } from "react";
import { beforeOpen } from "../../lib/group-stage.ts";
import { Failure } from "../../ui/components.tsx";
import { ActivityTab } from "./ActivityTab.tsx";
import { useGroupPage } from "./context.ts";
import { DecisionsTab } from "./DecisionsTab.tsx";
import { MembersTab } from "./MembersTab.tsx";
import { MoneyTab } from "./MoneyTab.tsx";
import { TITLES } from "./OldSection.tsx";
import { sectionOf } from "./section.ts";
import { useGroupStage } from "./stage.ts";
import { GettingStarted } from "./start/GettingStarted.tsx";
import { StrategiesTab } from "./StrategiesTab.tsx";
import { SectionTitle } from "./title.tsx";

const onHash = (listener: () => void): (() => void) => {
  addEventListener("hashchange", listener);
  return () => removeEventListener("hashchange", listener);
};

const PAGES = { money: MoneyTab, decisions: DecisionsTab, strategies: StrategiesTab, activity: ActivityTab, members: MembersTab };

export function GroupPages() {
  const { tab, name, asset } = useGroupPage();
  const section = sectionOf(tab) ?? "money";
  const stage = useGroupStage();
  const ofMoney = section === "money" || section === "decisions" || section === "strategies";
  // The way to Take out has its own address and nothing stands in front of it, once there is a group to take from.
  const hash = useSyncExternalStore(onHash, () => location.hash);
  const leaving = hash.endsWith("?leave") && !!asset.group;
  const starting = ofMoney && !leaving && beforeOpen(stage.phase);
  // Once getting started stands on an address it stays until the address changes, so that what it is showing, such as
  // the last signature going through, is not taken away by the next read. Money in the group ends it: it is running.
  const [kept, setKept] = useState<string | null>(null);
  const over = leaving || stage.phase === "running";
  if (starting ? kept !== tab : kept !== null && (kept !== tab || over)) setKept(starting ? tab : null);

  if (starting || (kept === tab && !over)) return <GettingStarted key={tab} />;
  if (ofMoney && (asset.reading || asset.unread)) {
    return (
      <>
        <SectionTitle title={asset.reading ? TITLES[tab] ?? <bdi>{name}</bdi> : "Group"} />
        {asset.reading ? <p className="pad muted" role="status">Reading the group…</p> : <>
          <Failure error={asset.unread} what="The group" />
          <button type="button" onClick={asset.reload}>Try again</button>
        </>}
      </>
    );
  }
  const Page = PAGES[section];
  return <Page />;
}
