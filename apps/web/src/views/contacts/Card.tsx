/** One person, in a glass disc where their star was. Remove and Block ask first. */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { People } from "@sync-stellar/schemas";
import { api } from "../../lib/api.ts";
import { useResource } from "../../lib/hooks.ts";
import { dateTime, shortTime } from "../../lib/network.ts";
import { Confirm } from "../../ui/Confirm.tsx";
import { Failure } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { callName } from "../../ui/Person.tsx";
import { blockQuestion, removeQuestion, type Actions } from "./actions.ts";
import { colourOf } from "./colours.ts";
import { Disc } from "./Disc.tsx";
import type { SkyContact } from "./Sky.tsx";

function AddToGroup({ person, sent, busy, onInvite }: {
  person: SkyContact; sent: People["sentInvitations"]; busy: boolean; onInvite: (group: { id: string; name: string }) => void;
}) {
  const groups = useResource("person-groups", (signal) => api("listGroups", { signal }));
  const not = new Set([...(person.sharedGroups ?? []).map((g) => g.id), ...sent.filter((i) => i.person.userId === person.userId).map((i) => i.groupId)]);
  const can = groups.data?.groups.filter((g) => !not.has(g.id));
  return (
    <>
      <Failure error={groups.error} what="Your groups" />
      {!!groups.error && <button type="button" onClick={groups.reload}>Try again</button>}
      {!groups.data && groups.loading && <p className="muted" role="status">Reading your groups…</p>}
      {can?.length === 0 && <p className="muted">No group to add them to.</p>}
      <div className="person-groups">
        {can?.map((g) => <button key={g.id} type="button" disabled={busy} aria-label={`Invite to ${g.name}`} onClick={() => onInvite(g)}><bdi>{g.name}</bdi></button>)}
      </div>
    </>
  );
}

export function Card({ person, last, sent, busy, actions, onClose }: {
  person: SkyContact;
  last: { text: string; at: string } | null;
  sent: People["sentInvitations"];
  busy: boolean;
  actions: Actions;
  onClose: () => void;
}) {
  const [view, setView] = useState<"main" | "more" | "groups">("main");
  const box = useRef<HTMLDivElement>(null);
  const name = callName(person);
  // The keyboard starts on the first thing to do, and on the first of each further step.
  useEffect(() => { box.current?.querySelector<HTMLElement>(view === "main" ? ".person-row a" : ".person-step button")?.focus({ preventScroll: true }); }, [view]);
  useEffect(() => { setView("main"); }, [person.userId]);

  return (
    <div
      className="person-card" role="dialog" aria-label={person.displayName} ref={box} style={{ "--c": colourOf(person.userId) } as CSSProperties}
      onKeyDown={(e) => { if (e.key === "Escape" && view !== "main" && !(e.target as Element).closest(".confirm")) { e.stopPropagation(); setView("main"); } }}
    >
      <button type="button" className="round person-shut" aria-label="Back to the sky" onClick={onClose}><Icon name="cross" /></button>
      <div className="person-in">
        {view === "main" ? <>
          <Disc person={person} size={64} />
          <h2><bdi>{person.displayName}</bdi></h2>
          {person.username && <p className="person-handle"><bdi>@{person.username}</bdi></p>}
          {last && (
            <blockquote>
              <bdi>{last.text}</bdi>
              <small>
                <time dateTime={last.at} title={dateTime(last.at)}>{shortTime(last.at)}</time>
                {person.unread > 0 && <b>{person.unread} unread</b>}
              </small>
            </blockquote>
          )}
          <p className="person-groups-line">
            {person.sharedGroups?.length
              ? person.sharedGroups.map((g, i) => <span key={g.id}>{i > 0 && " · "}<bdi>{g.name}</bdi></span>)
              : person.since ? <>Contacts since {new Date(person.since).toLocaleDateString("en-GB", { month: "long", year: "numeric" })}</> : null}
          </p>
          <div className="person-row">
            {person.chatId && <a className="button primary-link" href={`#/people/chat/${person.chatId}`} aria-label={`Message ${name}`}>Message</a>}
            <a className="button" href={`#/wallet/send/${person.userId}`} aria-label={`Send money to ${name}`}>Send money</a>
          </div>
          <button type="button" className="person-more" aria-label={`More for ${name}: add to a group, remove, block`} onClick={() => setView("more")}>•••</button>
        </> : (
          <div className="person-step">
            <h2>{view === "groups" ? <>Add <bdi>{person.displayName}</bdi> to</> : <bdi>{person.displayName}</bdi>}</h2>
            {view === "more" && <>
              <button type="button" onClick={() => setView("groups")}>Add to a group</button>
              <Confirm label="Remove" name={`Remove ${name}`} yes="Remove" disabled={busy} question={removeQuestion(person)} onYes={() => void actions.remove(person)} />
              <Confirm label="Block" name={`Block ${name}`} yes="Block" disabled={busy} question={blockQuestion(person)} onYes={() => void actions.block(person)} />
            </>}
            {view === "groups" && <AddToGroup person={person} sent={sent} busy={busy} onInvite={(g) => { setView("main"); void actions.invite(person, g); }} />}
            <button type="button" className="quiet" onClick={() => setView(view === "groups" ? "more" : "main")}>Back</button>
          </div>
        )}
      </div>
    </div>
  );
}
