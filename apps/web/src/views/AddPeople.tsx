/** Adding to a group: from accepted contacts only, and they still confirm. */
import { useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { useAction } from "../lib/hooks.ts";
import { ENDED, expired, gone } from "../lib/invitations.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import type { Member } from "../types.ts";
import { Failure, Section } from "../ui/components.tsx";
import { callName, PersonRow, Until } from "../ui/Person.tsx";
import "../styles/people.css";

export function AddPeople({ groupId, members, people, plain = false }: {
  groupId: string; members: readonly Member[]; people: PeopleLive;
  /** For a place that has its own title, such as the members page's sheet. */
  plain?: boolean;
}) {
  const action = useAction();
  const [said, setSaid] = useState("");
  const [what, setWhat] = useState("Inviting");
  const mark = useRef<HTMLParagraphElement>(null);
  const data = people.data;
  const invited = data?.sentInvitations.filter((i) => i.groupId === groupId) ?? [];
  const contacts = data?.contacts.filter((c) => !members.some((m) => m.userId === c.userId) && !invited.some((i) => i.person.userId === c.userId)) ?? [];

  const act = async (label: string, request: unknown, work: (key: string) => Promise<string>): Promise<void> => {
    setWhat(label);
    setSaid("");
    const done = await action.run(request, work);
    if (done === undefined) return;
    setSaid(done);
    people.reload();
    mark.current?.focus();
  };

  const body = (
    <>
      <p className="done" role="status" tabIndex={-1} ref={mark}>{said}</p>
      <Failure error={action.error} what={what} />
      {!data && people.loading && <p className="muted" role="status">Reading your contacts…</p>}
      <Failure error={people.error} what="Your contacts" />
      {!!people.error && <button type="button" onClick={people.reload}>Try again</button>}
      {invited.length > 0 && <>
        <h3>Invited, not joined yet</h3>
        {/* Dashed: not agreed yet. */}
        <ul className="invited-list">
          {invited.map((i) => (
            <li key={i.invitationId}>
              <PersonRow person={i.person} note={<span className="muted">{expired(i.expiresAt) ? "" : "Waiting for them to confirm. "}<Until at={i.expiresAt} /></span>}>
                <button type="button" disabled={action.busy} aria-label={`Withdraw the invitation to ${callName(i.person)}`}
                  onClick={() => void act("Withdrawing", ["withdraw", i.invitationId], async (key) => {
                    try {
                      await api("withdrawInvitation", { params: { id: groupId, invitationId: i.invitationId }, body: {}, key });
                    } catch (error) {
                      if (gone(error)) return ENDED;
                      throw error;
                    }
                    return `Withdrew the invitation to ${callName(i.person)}.`;
                  })}>Withdraw</button>
              </PersonRow>
            </li>
          ))}
        </ul>
      </>}
      {contacts.map((c) => (
        <PersonRow key={c.userId} person={c}>
          <button type="button" disabled={action.busy} aria-label={`Invite ${callName(c)}`} onClick={() => void act("Inviting", ["invite", groupId, c.userId], async (key) => {
            await api("inviteToGroup", { params: { id: groupId }, body: { personId: c.userId }, key });
            return `Invited ${callName(c)}. They join when they confirm.`;
          })}>Invite</button>
        </PersonRow>
      ))}
      {data && contacts.length === 0 && (
        <p className="muted">{data.contacts.length === 0 ? "You have no contacts yet. " : "All your contacts are in this group or invited. "}<a className="link" href="#/people">Add a friend</a></p>
      )}
      <p className="muted add-note">You can invite your contacts. They join only when they confirm, and an invitation waits 7 days. Joining gives access to the group chat only: it commits no funds and approves nothing.</p>
    </>
  );
  return plain ? <div className="add-people">{body}</div> : <Section title="Add people">{body}</Section>;
}
