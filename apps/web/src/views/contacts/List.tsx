/** The plain list: everything the sky holds, in rows, and the quiet corners it keeps out of sight. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { People, Person } from "@sync-stellar/schemas";
import { dateTime, shortTime } from "../../lib/network.ts";
import { Icon } from "../../ui/icons.tsx";
import { callName, Names } from "../../ui/Person.tsx";
import type { Actions } from "./actions.ts";
import { Disc } from "./Disc.tsx";
import type { SkyContact } from "./Sky.tsx";
import { WaitRow, type Waits } from "./Waiting.tsx";

const has = (person: { displayName: string; username: string | null }, wanted: string): boolean =>
  !wanted || person.displayName.toLocaleLowerCase().includes(wanted) || !!person.username?.includes(wanted);

export function List({ data, contacts, waits, busy, actions, lastOf, onOpen, onClose }: {
  data: People;
  contacts: readonly SkyContact[];
  waits: readonly Waits[];
  busy: boolean;
  actions: Actions;
  lastOf: (person: Person) => string | null;
  onOpen: (id: string) => void;
  onClose: () => void;
}) {
  const [find, setFind] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const wanted = find.trim().toLocaleLowerCase().replace(/^@/, "");
  const rows = contacts.filter((p) => has(p, wanted));
  const unread = rows.filter((p) => p.unread > 0);
  const rest = rows.filter((p) => p.unread === 0);
  // A chat whose two are no longer contacts is still there to read.
  const earlier = data.chats.filter((c) => !data.contacts.some((p) => p.userId === c.person.userId));

  const message = (person: Person, chatId: string | null): ReactNode => chatId && (
    <a className="button round" href={`#/people/chat/${chatId}`} aria-label={`Message ${callName(person)}`}><Icon name="right" /></a>
  );
  const row = (person: SkyContact) => (
    <li key={person.userId}>
      <button type="button" className="list-who" onClick={() => onOpen(person.userId)}>
        <Disc person={person} />
        <span className="list-words">
          <Names person={person} />
          {lastOf(person) && <bdi className="list-last">{lastOf(person)}</bdi>}
        </span>
      </button>
      {person.unread > 0 && <span className="count">{person.unread}<span className="sr-only"> unread</span></span>}
      {message(person, person.chatId)}
    </li>
  );
  const corner = (title: string, count: number, children: ReactNode) => count > 0 && (
    <details>
      <summary>{title}<span>{count}</span></summary>
      <ul>{children}</ul>
    </details>
  );

  return (
    <div className="contact-list" role="dialog" aria-label="All contacts">
      <header>
        <h2>All contacts</h2>
        <button type="button" onClick={onClose}>Back to the sky</button>
      </header>
      <div className="list-find">
        <Icon name="search" />
        <input ref={input} type="search" aria-label="Find in the list" placeholder="Find someone" autoComplete="off" value={find} onChange={(e) => setFind(e.target.value)} />
      </div>
      <div className="list-scroll">
        {!wanted && waits.length > 0 && <>
          <h3>Waiting for you</h3>
          <ul>{waits.map((w) => <li key={w.key} className="list-wait"><WaitRow wait={w} busy={busy} actions={actions} /></li>)}</ul>
        </>}
        {unread.length > 0 && <><h3>Unread</h3><ul>{unread.map(row)}</ul></>}
        {rows.length > 0 ? <>
          <h3>{contacts.length} contact{contacts.length === 1 ? "" : "s"}</h3>
          <ul>{rest.map(row)}</ul>
        </> : <p className="list-none">{wanted ? "No contact by that name" : "No contacts yet."}</p>}
        {corner("Requests you sent", data.outgoing.length, data.outgoing.map(({ requestId, person, createdAt }) => (
          <li key={requestId}>
            <span className="list-who"><Disc person={person} /><span className="list-words"><Names person={person} /><span className="list-last">Asked <time dateTime={createdAt} title={dateTime(createdAt)}>{shortTime(createdAt)}</time>, not answered</span></span></span>
            <button type="button" disabled={busy} aria-label={`Cancel the request to ${callName(person)}`} onClick={() => void actions.cancel(person, requestId)}>Cancel</button>
          </li>
        )))}
        {corner("Earlier chats", earlier.length, earlier.map((c) => (
          <li key={c.chatId}>
            <span className="list-who"><Disc person={c.person} /><span className="list-words"><Names person={c.person} /><span className="list-last">Read only{c.unread > 0 ? ` · ${c.unread} unread` : ""}</span></span></span>
            {message(c.person, c.chatId)}
          </li>
        )))}
        {corner("Blocked", data.blocked.length, data.blocked.map((person) => (
          <li key={person.userId}>
            <span className="list-who"><Disc person={person} /><span className="list-words"><Names person={person} /></span></span>
            <button type="button" disabled={busy} aria-label={`Unblock ${callName(person)}`} onClick={() => void actions.unblock(person)}>Unblock</button>
          </li>
        )))}
      </div>
    </div>
  );
}
