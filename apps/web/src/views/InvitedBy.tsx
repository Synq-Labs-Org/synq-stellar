/** An invite link opened by someone signed in: the sender's card, with the one right button. */
import { useState } from "react";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { Failure, Pill } from "../ui/components.tsx";
import { callName, PersonRow } from "../ui/Person.tsx";
import "../styles/people.css";

export function InvitedBy({ token, onChanged }: { token: string; onChanged: () => void }) {
  const opened = useResource(`invite:${token}`, (signal) => api("openInviteLink", { params: { token }, signal }));
  const action = useAction();
  const [sent, setSent] = useState(false);
  const person = opened.data?.person ?? null;
  const gone = opened.error instanceof ApiFailure && opened.error.code === "RESOURCE_NOT_FOUND";

  const add = (): void => void action.run(token, async (key) => {
    const result = await api("requestByInviteLink", { params: { token }, body: {}, key });
    opened.set(result);
    setSent(true);
    onChanged();
  });

  return (
    <div className="invited">
      <h1>{gone ? "This invite link no longer works" : "Someone invited you"}</h1>
      {opened.loading && !opened.data && <p className="muted" role="status">Reading the invite…</p>}
      {gone && <p>It may have expired or been revoked. You can find people by their username instead.</p>}
      {!gone && <Failure error={opened.error} what="The invite" />}
      {!gone && !!opened.error && <button type="button" onClick={opened.reload}>Try again</button>}
      {person && (
        <div className="card-found">
          <PersonRow person={person}>
            {person.relation === "NONE" && <button type="button" className="primary" disabled={action.busy} aria-label={`Add ${callName(person)}`} onClick={add}>Add</button>}
            {person.relation === "INCOMING" && <a className="button" href="#/people">Answer their request</a>}
            {person.relation === "REQUESTED" && <span className="tag waiting">Requested</span>}
            {person.relation === "CONTACT" && person.chatId && <a className="button" href={`#/people/chat/${person.chatId}`}>Message</a>}
            {person.relation === "BLOCKED" && <span className="tag">Blocked by you</span>}
            {person.relation === "SELF" && <span className="tag">This is your own link</span>}
          </PersonRow>
        </div>
      )}
      <p role="status">{person?.relation === "REQUESTED" ? `${sent ? "Request sent. " : ""}${callName(person)} has to accept before either of you can message.` : ""}</p>
      <Failure error={action.error} what="Adding" />
      <Pill href="#/people" kind="sur">Go to Contacts</Pill>
    </div>
  );
}
