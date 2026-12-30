/**
 * Adding people to the group just made: contacts as faces, and one button that sends an invitation to each. The same
 * rules as the members page (AddPeople.tsx): only contacts, who join when they accept, and nobody is asked twice.
 */
import { useEffect, useRef, useState } from "react";
import type { Profile } from "@sync-stellar/schemas";
import { api } from "../../lib/api.ts";
import { useAction, useResource } from "../../lib/hooks.ts";
import type { PeopleLive } from "../../lib/usePeople.ts";
import { Failure, Pill } from "../../ui/components.tsx";
import { callName, Face } from "../../ui/Person.tsx";

/** How long "Invited" stays on screen before the chat opens. */
const PAUSE = 900;

export function AddStep({ groupId, me, people, onDone }: { groupId: string; me: string; people: PeopleLive; onDone: () => void }) {
  const detail = useResource(`new-group:${groupId}`, (signal) => api("getGroup", { params: { id: groupId }, signal }));
  const action = useAction();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  /** Who was asked from here, and what came of it: null once sent, else why not. */
  const [results, setResults] = useState<ReadonlyMap<string, { person: Profile; error: unknown }>>(new Map());
  const [sending, setSending] = useState(false);
  const running = useRef(false);
  const chat = `#/g/${groupId}/chat`;
  const { reload } = people;
  useEffect(() => { reload(); }, [reload]);

  // Only the maker adds people; anyone else has no business on this page.
  const members = detail.data?.members;
  const stranger = !!members && !members.some((m) => m.userId === me && m.role === "CREATOR");
  useEffect(() => { if (stranger) location.replace(chat); }, [stranger, chat]);

  const data = people.data;
  const invited = new Map((data?.sentInvitations ?? []).filter((i) => i.groupId === groupId).map((i) => [i.person.userId, i.person as Profile]));
  const listed = new Map<string, Profile>();
  for (const c of data?.contacts ?? []) if (!members?.some((m) => m.userId === c.userId)) listed.set(c.userId, c);
  for (const [id, person] of invited) listed.set(id, person);
  for (const [id, r] of results) if (!listed.has(id)) listed.set(id, r.person);

  /** The server's list counts over a lost answer: an invitation it shows was sent. */
  const sent = (id: string): boolean => invited.has(id) || results.get(id)?.error === null;
  const failed = (id: string): boolean => !sent(id) && results.has(id);
  const waiting = [...picked].filter((id) => !sent(id) && listed.has(id));
  const retry = waiting.some(failed);
  const tried = results.size > 0 || invited.size > 0;
  const allSent = results.size > 0 && !sending && waiting.length === 0;

  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    if (!allSent) return;
    const timer = setTimeout(() => done.current(), PAUSE);
    return () => clearTimeout(timer);
  }, [allSent]);

  const send = async (): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setSending(true);
    // One at a time, each with its own key, so that trying one again cannot send it twice.
    for (const id of waiting) {
      const person = listed.get(id)!;
      let error: unknown = null;
      await action.run(["invite", groupId, id], async (key) => {
        try {
          await api("inviteToGroup", { params: { id: groupId }, body: { personId: id }, key });
        } catch (why) {
          error = why;
          throw why;
        }
      });
      setResults((was) => new Map(was).set(id, { person, error }));
    }
    running.current = false;
    setSending(false);
    reload();
  };

  const toggle = (id: string): void => setPicked((was) => {
    const next = new Set(was);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const reading = (!data && people.loading) || (!detail.data && detail.loading);
  const unread = !!people.error || !!detail.error;
  const none = !reading && !unread && listed.size === 0;
  const count = waiting.length;

  return (
    <>
      <h1 data-focus="" tabIndex={-1}>Add people</h1>
      {detail.data && <p className="new-sub"><bdi>{detail.data.group.name}</bdi> is created.</p>}
      {reading && <p className="new-quiet" role="status">Reading your contacts…</p>}
      <Failure error={people.error} what="Your contacts" />
      <Failure error={detail.error} what="The group" />
      {unread && <button type="button" onClick={() => { people.reload(); detail.reload(); }}>Try again</button>}
      {none && <p className="new-none">No contacts yet. <a className="link" href="#/people">Add people or get your invite link</a></p>}
      {!reading && !unread && listed.size > 0 && (
        <>
          <ul className="new-faces" aria-label="Your contacts">
            {[...listed].map(([id, person]) => (
              <li key={id}>
                <button type="button" className="new-face" aria-pressed={sent(id) ? undefined : picked.has(id)} disabled={sending || sent(id)}
                  data-state={sent(id) ? "sent" : failed(id) ? "failed" : undefined} onClick={() => toggle(id)}>
                  <span className="new-face-picture" aria-hidden="true"><Face person={person} size={64} /></span>
                  <bdi className="new-face-name">{person.displayName}</bdi>
                  <span className="new-face-note">
                    {sent(id) ? "Invited" : failed(id) ? "Not sent" : person.username ? <bdi>@{person.username}</bdi> : "No username yet"}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <p className="new-quiet">They join when they accept. No money moves.</p>
        </>
      )}
      <p className="sr-only" role="status">{allSent ? "Invitations sent." : sending ? "Sending invitations." : ""}</p>
      <div className="new-actions" data-done={allSent ? "" : undefined}>
        {!none && !unread && (
          <Pill kind="pri" className="new-invite" disabled={sending || allSent || count === 0} onClick={() => void send()}>
            {sending ? "Sending…" : allSent ? "Invited" : retry ? "Try again" : count > 1 ? `Invite ${count} people` : "Invite"}
          </Pill>
        )}
        <Pill kind={none || unread || allSent ? "pri" : "sur"} className="new-skip" disabled={sending} onClick={onDone}>
          {allSent || tried || unread ? "Open chat" : "Skip"}
        </Pill>
      </div>
      <div className="new-problem">
        {[...results].filter(([id]) => failed(id)).map(([id, r]) => <Failure key={id} error={r.error} what={`Inviting ${callName(r.person)}`} />)}
      </div>
    </>
  );
}
