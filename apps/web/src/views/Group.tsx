import { tellApart } from "../lib/names.ts";
import { MemberNames } from "../ui/Isolated.tsx";
import { useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { ChatEvent } from "@sync-stellar/schemas";
import { api, ApiFailure, sessionLost } from "../lib/api.ts";
import { openEventStream, type StreamState } from "../lib/stream.ts";
import { memberColours } from "../lib/colours.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import type { Member, Names } from "../types.ts";
import { Failure, Notice, Section } from "../ui/components.tsx";
import { useAssetGroup } from "./asset-groups/Page.tsx";
import { useChoice } from "../lib/asset-groups-setup.ts";
import { rememberGroups } from "../lib/group-look.ts";
import { InvitedNames } from "../lib/invited.ts";
import { needsYes } from "../lib/group-stage.ts";
import { GroupPageContext, type GroupPageState } from "./group/context.ts";
import { GroupPages } from "./group/GroupPages.tsx";
import { Room } from "./group/Room.tsx";
import { OrbStage } from "./group/orb.tsx";
import { GroupReadsProvider } from "./group/reads.tsx";
import { useGroupStage } from "./group/stage.ts";
import { StateLine } from "./group/StateLine.tsx";
import { WhoSees } from "./who-sees/WhoSees.tsx";
import { NOT_SET_UP } from "./group/start/GettingStarted.tsx";
import { RulesEnding } from "./group/RulesEnding.tsx";
import type { Mode } from "../lib/asset-groups.ts";
import { useNarrow } from "../lib/media.ts";
import { GroupHeader } from "../ui/Shell.tsx";
import { EMPTY_MONEY, placesToCome, useAssetMoney, useVaultMoney } from "./group/money.tsx";
import { usePoolPlaces } from "./group/pools/usePoolPlaces.ts";
import { useNow, useResource } from "../lib/hooks.ts";
import { isNotice, merge } from "../lib/leaving.ts";
import { Departed } from "./leaving/Departed.tsx";
import { depart, useDeparture } from "./leaving/departure.ts";

export const TABS = ["map", "moves", "chat", "preferences", "mandate", "funding", "vault", "strategies", "activity", "members"] as const;
export type Tab = (typeof TABS)[number];

const STREAM: Record<StreamState, string> = { connecting: "Connecting…", live: "Live", reconnecting: "Reconnecting…" };

/** The header, with the Decisions tab marked while rules wait for the reader. */
function FrameHeader(header: ComponentProps<typeof GroupHeader>) {
  const stage = useGroupStage();
  return <GroupHeader {...header} needsYes={needsYes(stage)} />;
}

/** The group's page with its money read for whichever kind of group it is. */
function GroupRoom({ members, asset, revision, waiting, stored, ...room }: Omit<ComponentProps<typeof Room>, "money" | "coins" | "unread"> & {
  members: readonly Member[] | null; asset: ReturnType<typeof useAssetGroup>; revision: string;
  /** For the maker of a group that waits to be set up: who has been asked and has not joined. Null otherwise. */
  waiting: readonly string[] | null;
  /** What the group was made to hold, where that was stored. */
  stored: Mode | null;
}) {
  // A group made to hold coins never has the earlier vault, so none is read for it.
  const old = members !== null && !stored && !asset.reading && !asset.group && !asset.unread;
  const vault = useVaultMoney(old, room.groupId, room.me, members ?? [], revision);
  const maker = members?.find((m) => m.role === "CREATOR");
  const coins = useAssetMoney(asset.group, room.groupId, useNow(15_000), maker?.userId === room.me ? null : maker?.displayName ?? "Its maker");
  const pooled = usePoolPlaces(asset.group, coins, room.groupId, useNow(15_000));
  const unread = { ...EMPTY_MONEY, status: "unread" as const, spoken: "The balance cannot be read" };
  // Such a group is said not to be set up only when the server says so: a failed read is not that.
  const held = stored && !asset.group && !asset.unread
    ? { ...(asset.unmade ? { ...EMPTY_MONEY, status: "none" as const, spoken: "Not set up yet" } : asset.reading ? EMPTY_MONEY : unread), holds: stored, places: asset.unmade ? placesToCome(stored, room.groupId) : [] }
    : null;
  const read = asset.unread ? unread : asset.group ? pooled : held ?? vault;
  // Before its set-up, its maker sees who is in and the way on.
  const money = read.status === "none" && (held || waiting) ? {
    ...read, setUp: waiting ? `#/g/${room.groupId}/members` : null,
    serious: [{ key: "none", content: waiting ? "Set up the group once everyone has joined. Those people are its founders." : NOT_SET_UP }],
    facts: waiting ? [...(members ?? []).map((m) => [m.userId === room.me ? "You" : m.displayName, "Joined"] as const), ...waiting.map((name) => [name, "Invited"] as const)] : null,
  } : read;
  return (
    <Room {...room} money={money} coins={asset.group !== null} unread={asset.unread ? (
      <>
        <Failure error={asset.unread} what="The group" />
        <button type="button" onClick={asset.reload}>Try again</button>
      </>
    ) : null} />
  );
}

export function GroupView({ groupId, tab, me, onAccessLost, people, open = openEventStream }: {
  groupId: string; tab: Tab; me: string; onAccessLost: () => void; open?: typeof openEventStream; people?: PeopleLive;
}) {
  const [events, setEvents] = useState<ChatEvent[]>([]);
  const [state, setState] = useState<StreamState>("connecting");
  const [lost, setLost] = useState(false);
  const head = useRef<HTMLDivElement>(null);
  const narrow = useNarrow();
  const frameRef = useRef<HTMLDivElement>(null);
  const add = useCallback((event: ChatEvent) => setEvents((list) => merge(list, event)), []);
  const last = (...kinds: ChatEvent["kind"][]): string => events.filter((e) => kinds.includes(e.kind)).at(-1)?.seq ?? "0";
  const detail = useResource(`group:${groupId}`, (signal) => api("getGroup", { params: { id: groupId }, signal }), undefined,
    // Nothing announces a member's new account, so the list is read again each time it is opened. A notice says that
    // somebody left or was removed.
    `${last("MEMBER_JOINED")}:${events.filter(isNotice).length}:${tab === "members"}:${tab === "map"}`);

  const lose = useCallback(() => {
    // Nothing of a group stays on screen once access to it is gone.
    setLost(true);
    setEvents([]);
    onAccessLost();
  }, [onAccessLost]);

  useEffect(() => (lost ? undefined : open(groupId, {
    onEvent: add,
    onState: setState,
    onEnd: (reason) => (reason === "session" ? sessionLost() : lose()),
  })), [groupId, open, add, lose, lost]);

  // The reader's own leaving closes the page as soon as the server has said so, ahead of the stream.
  const departure = useDeparture(groupId);
  useEffect(() => { depart(groupId, null); }, [groupId]);
  useEffect(() => { if (departure === "left") lose(); }, [departure, lose]);
  /** The group's name, once it was read: somebody who was in is told what happened, anybody else only that there is no access. */
  const was = useRef<string | null>(null);
  if (detail.data) was.current = detail.data.group.name;

  // A new section starts at its top. The chat scrolls itself to its newest message.
  useEffect(() => { if (tab !== "chat") document.documentElement.scrollTop = 0; }, [tab]);

  // Read again on each change of section, so that a tab left open does not keep showing the other kind of group.
  const asset = useAssetGroup(groupId, tab);
  const local = useChoice(groupId);
  const read = detail.data?.group;
  useEffect(() => { if (read) rememberGroups([read]); }, [read]);
  const refused = detail.error instanceof ApiFailure && detail.error.code === "GROUP_NOT_FOUND";
  useEffect(() => { if (refused) lose(); }, [refused, lose]);

  if (lost || refused || departure === "left") {
    if (was.current !== null) return <Departed groupId={groupId} name={was.current} />;
    return (
      <Section title="No access">
        <p className="pad" role="alert">You do not have access to this group. It may not exist, or your membership has ended. <a href="#/">Back to groups</a></p>
      </Section>
    );
  }

  // Names that read the same, and somebody else named "You", are told apart on every page that draws from this list.
  const listed = detail.data ? tellApart(detail.data.members, me) : null;
  const members = listed ?? [];
  const names: Names = (id) => members.find((m) => m.userId === id)?.displayName ?? "Former or unknown member";
  const isCreator = members.some((m) => m.userId === me && m.role === "CREATOR");
  // What the group was made to hold is stored with it, so the maker's set-up starts from it on any device.
  const stored = detail.data?.group.holds ?? null;
  const choice = !stored ? local : isCreator ? { mode: stored, ...(local?.priced ? { priced: true } : {}) } : null;
  /** Made to hold these and not set up: it gets no vault of the earlier kind. */
  const held = asset.notStarted && !!stored;

  const name = detail.data?.group.name ?? "Group";
  const invited = people?.data?.sentInvitations.filter((i) => i.groupId === groupId && !members.some((m) => m.userId === i.person.userId)).map((i) => i.person.displayName) ?? [];
  const written = [...members.map((m) => m.displayName), ...invited];
  const colours = memberColours(members, me);
  const stream = <span className={`stream stream-${state}`} role="status" title={STREAM[state]}>{STREAM[state]}</span>;
  const interrupted = state === "reconnecting" && <Notice tone="warn">Live updates are interrupted. What you see may be out of date.</Notice>;
  const page: GroupPageState = {
    groupId, tab, me, name, members, names, colours, events, stream: state, people, isCreator, asset, choice, held,
    detail: { data: detail.data, error: detail.error, loading: detail.loading }, revision: last,
  };
  const room = tab === "chat" || tab === "map";

  // Every section stands under the same header, in the same place in the tree, so that it stays as it is between them.
  // So does the orb of the five tabs, which is kept while the chat has its own.
  const frame = (view: "rest" | "open" | "section", body: ReactNode) => (
    <GroupPageContext.Provider value={page}>
    <MemberNames.Provider value={written}>
      <GroupReadsProvider groupId={groupId} enabled={asset.group !== null && !room}
        revision={`${tab}:${last("SHARES_CREDITED", "REDEEM_STATE", "TX_STATE", "MANDATE_PROPOSED", "MANDATE_APPROVED", "MANDATE_ACTIVE", "MANDATE_PAUSED", "AGENT_REVOKED", "MEMBER_JOINED")}`}>
        <div className="group-frame" data-view={view} ref={frameRef}>
          <OrbStage groupId={groupId} frame={frameRef}>
            <div className="room-head" ref={head} inert={narrow && view === "open"}>
              <FrameHeader groupId={groupId} name={name} tab={tab}
                actions={<>{stream}<WhoSees compact about={{ kind: "group", groupId, me, unset: held }} /></>} />
            </div>
            {body}
          </OrbStage>
        </div>
      </GroupReadsProvider>
    </MemberNames.Provider>
    </GroupPageContext.Provider>
  );

  // Asked once it is known which kind of group this is. Said here, above every tab's page, so that no page can leave it out.
  const ending = !asset.reading && !asset.unread && !held && !asset.notStarted && <RulesEnding groupId={groupId} coins={asset.group !== null} events={events} />;
  // The chat and the map are one page, which stays as it is while its orb comes out into the orbit and goes back.
  // It opens before the group is set up too: the way to the set-up is a button on it.
  if (room) {
    return frame(tab === "map" ? "open" : "rest", (
      <InvitedNames.Provider value={invited}>
      <GroupRoom waiting={isCreator && asset.notStarted && choice ? invited : null} stored={stored} groupId={groupId} head={head} open={tab === "map"} me={me} members={listed} asset={asset}
        events={events} names={names} colours={colours} onPosted={add} stream={state}
        revision={last("SHARES_CREDITED", "REDEEM_STATE", "TX_STATE", "PLAN_PROPOSED", "PLAN_DENIED", "MANDATE_ACTIVE", "MEMBER_JOINED")}
        alerts={<>{interrupted}{ending}{detail.error !== null && <><Failure error={detail.error} what="Group" /><button type="button" onClick={detail.reload}>Try again</button></>}</>} />
      </InvitedNames.Provider>
    ));
  }
  return frame("section", (
    <>
      <StateLine />
      {ending}
      <GroupPages />
    </>
  ));
}
