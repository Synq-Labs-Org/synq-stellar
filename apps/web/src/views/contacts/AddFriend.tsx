/** Add a friend: their exact username and nothing else is looked up, or a link of your own to send them. */
import { useEffect, useRef, useState } from "react";
import type { Person } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { normalizeUsername, usernameProblem } from "../../lib/names.ts";
import { Failure, Pill } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { callName, Names } from "../../ui/Person.tsx";
import { InviteLink } from "../InviteLink.tsx";
import type { Actions } from "./actions.ts";
import { Disc } from "./Disc.tsx";

export interface Found { name: string; person: Person | null; error: unknown }

export function AddFriend({ me, online, busy, actions, version, withLink, onFound, onClose }: {
  me: string; online: boolean; busy: boolean; actions: Actions;
  /** Moves when an action is done: what was found is then asked for again. */
  version: number;
  withLink: boolean;
  onFound: (person: Person | null) => void;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [looking, setLooking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [link, setLink] = useState(withLink);
  const asked = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!withLink) input.current?.focus(); }, [withLink]);

  /** An answer for an earlier search never replaces a later one. */
  const find = async (name: string, quietly = false): Promise<void> => {
    const mine = ++asked.current;
    // Asked again after an action, the answer already shown stays until the new one is in.
    if (!quietly) setLooking(true);
    try {
      const { person } = await api("findPerson", { query: { username: name } });
      if (mine !== asked.current) return;
      setFound({ name, person, error: null });
      onFound(person);
    } catch (error) {
      if (mine !== asked.current) return;
      const missing = error instanceof ApiFailure && error.code === "RESOURCE_NOT_FOUND";
      setFound({ name, person: null, error: missing ? null : error });
      onFound(null);
    }
    setLooking(false);
  };
  const search = (): void => {
    const name = normalizeUsername(typed.trim());
    const why = name ? usernameProblem(name) : "Type a username.";
    setProblem(why);
    if (why) { setFound(null); onFound(null); asked.current++; setLooking(false); return; }
    void find(name);
  };
  const again = useRef(version);
  useEffect(() => {
    if (again.current === version) return;
    again.current = version;
    if (found?.person) void find(found.name, true);
  }, [version]);

  const person = !looking ? found?.person : null;
  /** The one right button for where the two of them stand. */
  const button = (p: Person) => {
    switch (p.relation) {
      case "NONE": return <button type="button" className="primary" disabled={busy} aria-label={`Add ${callName(p)}`} onClick={() => void actions.add(p)}>Add</button>;
      case "REQUESTED": return <span className="tag waiting-tag">Requested</span>;
      case "INCOMING": return p.requestId && <button type="button" className="primary" disabled={busy} aria-label={`Accept ${callName(p)}`} onClick={() => void actions.accept(p, p.requestId!)}>Accept</button>;
      case "CONTACT": return p.chatId && <a className="button" href={`#/people/chat/${p.chatId}`} aria-label={`Message ${callName(p)}`}>Message</a>;
      case "BLOCKED": return <button type="button" disabled={busy} aria-label={`Unblock ${callName(p)}`} onClick={() => void actions.unblock(p)}>Unblock</button>;
      case "SELF": return <span className="tag">This is you</span>;
    }
  };

  return (
    <div className="add-friend" role="dialog" aria-label="Add a friend">
      <button type="button" className="round add-shut" aria-label="Close" onClick={onClose}><Icon name="cross" /></button>
      <div className="add-column">
        <div className="add-result" id="find-said" role="status" aria-live="polite">
          {problem && <p className="add-problem">{problem}</p>}
          {looking && <p className="muted">Looking…</p>}
          {!looking && found && !found.person && !found.error && <p>Nobody has the username <bdi>@{found.name}</bdi>. It has to be exact.</p>}
          {person && (
            <div className="add-found" key={person.userId}>
              <Disc person={person} size={56} />
              <Names person={person} />
              {button(person)}
            </div>
          )}
        </div>
        {!looking && !!found?.error && <Failure error={found.error} what="The search" />}
        <form className="add-form" role="search" onSubmit={(e) => { e.preventDefault(); search(); }}>
          <label htmlFor="find-name">Their exact username</label>
          <div className="add-field">
            <span aria-hidden="true">@</span>
            <input ref={input} id="find-name" type="search" value={typed} maxLength={21} autoComplete="off" autoCapitalize="none" spellCheck={false}
              aria-invalid={problem !== null || undefined} aria-describedby="find-said"
              onChange={(e) => { setTyped(e.target.value.replace(/^@/, "")); setProblem(null); }} />
            <button type="submit" className="round" aria-label="Find" disabled={!online}><Icon name="right" /></button>
          </div>
        </form>
        {link ? <div className="add-link"><InviteLink key={me} /></div>
          : <Pill kind="sur" icon="copy" onClick={() => setLink(true)}>Invite link</Pill>}
      </div>
    </div>
  );
}
