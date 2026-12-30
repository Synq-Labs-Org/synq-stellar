/** Decisions: whether the group needs a yes, what it has agreed, and the ways to stop things. */
import { useNow } from "../../lib/hooks.ts";
import type { Where } from "../../lib/asset-groups-operation.ts";
import { Failure, Notice } from "../../ui/components.tsx";
import { ExampleNotice } from "../../ui/PayParts.tsx";
import type { AssetPageProps } from "../asset-groups/Page.tsx";
import { Rules } from "../asset-groups/Rules.tsx";
import { Mandates } from "../Mandates.tsx";
import { Moves } from "../Moves.tsx";
import { Preferences } from "../Preferences.tsx";
import { useGroupPage } from "./context.ts";
import { OldSection } from "./OldSection.tsx";
import { OrbSlot } from "./orb.tsx";
import { useGroupReads } from "./reads.tsx";
import "./decisions-tab.css";

export function DecisionsTab() {
  const { groupId, tab, me, name, members, names, events, asset, isCreator, revision, stream, detail } = useGroupPage();
  if (asset.group) {
    return (
      <>
        {stream === "reconnecting" && <Notice tone="warn">Live updates are interrupted. What you see may be out of date.</Notice>}
        <Failure error={detail.error} what="Group" />
        <DecisionsAsset groupId={groupId} group={asset.group} name={name} people={members} me={me} names={names} onSetUp={asset.reload} />
      </>
    );
  }
  return (
    <OldSection>
      {tab === "moves" && <Moves groupId={groupId} revision={revision("PLAN_PROPOSED", "PLAN_DENIED")} />}
      {tab === "preferences" && <Preferences groupId={groupId} />}
      {tab === "mandate" && <Mandates groupId={groupId} names={names} canDeploy={isCreator}
        revoked={events.flatMap((e) => (e.kind === "AGENT_REVOKED" ? [String((e.payload as { mandateHash?: unknown }).mandateHash)] : []))}
        revision={revision("MANDATE_PROPOSED", "MANDATE_APPROVED", "MANDATE_ACTIVE", "MANDATE_PAUSED", "AGENT_REVOKED")} />}
    </OldSection>
  );
}

/** The rules of a group that holds coins. */
export function DecisionsAsset({ groupId, group, name, people, me, names }: AssetPageProps) {
  const { terms, holders, reload } = useGroupReads();
  const now = useNow(15_000);
  const member = people.find((p) => p.userId === me)?.smartAccount ?? "";
  const where: Where = { groupId, group, member };
  return (
    <>
      <h2 className="sr-only">Decisions, <bdi>{name}</bdi></h2>
      <ExampleNotice />
      <OrbSlot size="small" />
      <Rules where={where} people={people} terms={terms.data} termsError={terms.error} holders={holders.data} names={names} now={now} onChanged={reload} />
    </>
  );
}
