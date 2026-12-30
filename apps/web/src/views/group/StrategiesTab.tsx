/** Strategies: what the group's money is doing, what the agent may do, and the ways to stop it. */
import { useState } from "react";
import type { ChatEvent } from "@sync-stellar/schemas";
import type { Mode } from "../../lib/asset-groups.ts";
import type { Where } from "../../lib/asset-groups-operation.ts";
import { useNow } from "../../lib/hooks.ts";
import { NO_AGENT_PIN_MESSAGE } from "../../lib/pins.ts";
import { Failure, Notice } from "../../ui/components.tsx";
import { ExampleNotice } from "../../ui/PayParts.tsx";
import type { AssetPageProps } from "../asset-groups/Page.tsx";
import { AssetFailure } from "../asset-groups/parts.tsx";
import { useRulesActions } from "../asset-groups/useRulesActions.ts";
import { GroupStrategies } from "../strategies/GroupStrategies.tsx";
import { useGroupPage } from "./context.ts";
import { Signing } from "./decisions-tab/Signing.tsx";
import { StopSheet } from "./decisions-tab/StopSheet.tsx";
import { OldSection } from "./OldSection.tsx";
import { OrbSlot } from "./orb.tsx";
import { useGroupReads } from "./reads.tsx";
import { AgentCard, type AgentState } from "./strategies-tab/AgentCard.tsx";
import { CoinOrbs } from "./strategies-tab/CoinOrbs.tsx";
import { places } from "./strategies-tab/holdings.ts";
import { LastMoves } from "./strategies-tab/LastMoves.tsx";
import "./decisions-tab.css";
import "./strategies-tab.css";

export function StrategiesTab() {
  const { groupId, me, name, members, names, events, asset, revision, stream, detail } = useGroupPage();
  if (asset.group) {
    return (
      <>
        {stream === "reconnecting" && <Notice tone="warn">Live updates are interrupted. What you see may be out of date.</Notice>}
        <Failure error={detail.error} what="Group" />
        <StrategiesAsset groupId={groupId} group={asset.group} name={name} people={members} me={me} names={names} onSetUp={asset.reload} events={events} />
      </>
    );
  }
  return (
    <OldSection>
      <GroupStrategies groupId={groupId} me={me} revision={revision("PLAN_PROPOSED", "PLAN_DENIED")} />
    </OldSection>
  );
}

/** The money of a group that holds coins, by what it is doing. */
export function StrategiesAsset({ groupId, group, name, people, me, names, events = [] }: AssetPageProps & { events?: readonly ChatEvent[] }) {
  const { balances, terms, holders, reload } = useGroupReads();
  const now = useNow(15_000);
  const member = people.find((p) => p.userId === me)?.smartAccount ?? "";
  const where: Where = { groupId, group, member };
  const { approval, active, proposal, inForce, missingAgent, inRules, editMembers, pause, revokeAgent } = useRulesActions(
    { where, people, terms: terms.data, holders: holders.data, names, now, onChanged: reload });
  const [stopping, setStopping] = useState(false);

  const paused = !!active?.paused;
  const stopped = !!active?.agentRevoked;
  const ended = !!active && (Date.parse(active.expiresAt) <= now || (!!inForce.params && Number(inForce.params.agentExpiresAt) * 1000 <= now));
  const state: AgentState = !terms.data || (active && !inForce.params) ? (stopped ? "Stopped" : paused ? "Paused" : "Not known")
    : !active ? "No rules" : stopped ? "Stopped" : paused ? "Paused" : ended ? "Ended" : "On";
  const shown = places(group.mode as Mode, balances.data);

  return (
    <>
      <h2 className="sr-only">Strategies, <bdi>{name}</bdi></h2>
      <ExampleNotice />
      <OrbSlot size="small" />
      <div className="decide strategy">
        {missingAgent && <Notice tone="warn">{NO_AGENT_PIN_MESSAGE}</Notice>}
        <AssetFailure error={balances.error} what="The group's money" />
        <AssetFailure error={terms.error} what="The group's rules" />
        <CoinOrbs places={shown} beads={state === "On"} />
        {!balances.data && !balances.error && <p className="muted" role="status">Reading the group&apos;s money…</p>}
        <AgentCard state={state} params={inForce.params} balances={balances.data ?? null} paused={paused} stopped={stopped} onStop={() => setStopping(true)}
          changeHref={inRules && !proposal && editMembers ? `#/g/${groupId}/mandate` : null} />
        <LastMoves events={events} />
      </div>
      {stopping && <StopSheet member={where.member} paused={paused} stopped={stopped} onPause={pause} onStop={revokeAgent} onClose={() => setStopping(false)} />}
      <Signing approval={approval} />
    </>
  );
}
