/**
 * Contacts, on one page: you are the glass orb, each contact a star, groups constellations and requests comets, with a
 * plain list one tap away. Someone is added by their exact username or by your own link: nothing here lists strangers.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { Person } from "@sync-stellar/schemas";
import { useAction } from "../lib/hooks.ts";
import { useOnline } from "../lib/online.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import { Failure, Notice, Pill } from "../ui/components.tsx";
import { Icon } from "../ui/icons.tsx";
import { actions as make, type Act, type Invitation } from "./contacts/actions.ts";
import { AddFriend } from "./contacts/AddFriend.tsx";
import { Card } from "./contacts/Card.tsx";
import { List } from "./contacts/List.tsx";
import { Sky, type SkyContact, type SkyHandle } from "./contacts/Sky.tsx";
import { Waiting, waitsOf } from "./contacts/Waiting.tsx";
import "../styles/people.css";
import "./contacts/contacts.css";

export { blockQuestion, removeQuestion } from "./contacts/actions.ts";

type Panel = null | { is: "list" } | { is: "add"; link: boolean };

export function People({ people, me, onJoined }: { people: PeopleLive; me: string; onJoined: (groupId: string) => void }) {
  const action = useAction();
  const online = useOnline();
  const data = people.data;
  const [said, setSaid] = useState<{ text: string; round: number; focus: boolean } | null>(null);
  const round = useRef(0);
  const [what, setWhat] = useState("That");
  const [joined, setJoined] = useState<Invitation | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [find, setFind] = useState("");
  const [group, setGroup] = useState<string | null>(null);
  const [waitAt, setWaitAt] = useState(0);
  const [found, setFound] = useState<Person | null>(null);
  const [version, setVersion] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLParagraphElement>(null);
  const sky = useRef<SkyHandle>(null);
  // A name or photo someone changed is announced to nobody, so the list is read again on each visit.
  const { reload } = people;
  useEffect(() => { reload(); }, [reload]);

  const act: Act = async (label, request, work) => {
    setWhat(label);
    setSaid(null);
    setJoined(null);
    const done = await action.run(request, work);
    if (done === undefined) return;
    setSaid({ text: done, round: ++round.current, focus: true });
    people.reload();
    setVersion((n) => n + 1);
  };
  // The button pressed is often gone by now.
  useEffect(() => { if (said?.focus) mark.current?.focus(); }, [said]);
  const actions = make(act, (invitation) => { setJoined(invitation); onJoined(invitation.groupId); });
  const busy = action.busy || !online;

  const contacts: SkyContact[] = useMemo(() => (data?.contacts ?? []).map((person) => {
    const chat = data!.chats.find((c) => c.chatId === person.chatId);
    return { ...person, unread: chat?.unread ?? 0, lastAt: chat?.lastAt ?? null };
  }), [data]);
  const requests = useMemo(() => (data?.incoming ?? []).map((r) => r.person), [data]);
  const asked = useMemo(() => (data?.outgoing ?? []).map((r) => r.person), [data]);
  const waits = waitsOf(data);
  const at = waits.length ? Math.min(waitAt, waits.length - 1) : 0;
  const lastOf = (person: Person) => data?.chats.find((c) => c.chatId === person.chatId)?.lastMessage ?? null;

  const wanted = find.trim().toLocaleLowerCase().replace(/^@/, "");
  const { hits, match } = useMemo(() => {
    if (!wanted) return { hits: null, match: null };
    const found = contacts.filter((p) => p.displayName.toLocaleLowerCase().includes(wanted) || p.username?.includes(wanted));
    const first = found.find((p) => p.displayName.toLocaleLowerCase().startsWith(wanted) || p.username?.startsWith(wanted)) ?? found[0];
    return { hits: new Set(found.map((p) => p.userId)), match: first?.userId ?? null };
  }, [contacts, wanted]);

  const person = contacts.find((p) => p.userId === open) ?? null;
  // Whoever was removed or blocked has left the sky, and their card with them.
  useEffect(() => { if (open && !person) setOpen(null); }, [open, person]);
  const last = person ? lastOf(person) : null;
  const empty = !!data && contacts.length === 0 && waits.length === 0 && asked.length === 0;

  const star = (id: string): void => { root.current?.querySelector<HTMLElement>(`[data-star="${id}"]`)?.focus({ preventScroll: true }); };
  const openPerson = (id: string): void => { setPanel(null); setOpen(id); };
  const closePerson = (): void => {
    const was = open;
    setOpen(null);
    // The stars are shown again by the next frame; only then can one take the keyboard.
    if (was) requestAnimationFrame(() => requestAnimationFrame(() => star(was)));
  };
  const back = (name: string): void => { queueMicrotask(() => root.current?.querySelector<HTMLElement>(`[data-back="${name}"]`)?.focus()); };
  const closeList = (): void => { setPanel(null); back("list"); };
  const closeAdd = (): void => { setPanel(null); setFound(null); back("add"); };
  const openAdd = (link = false): void => { setOpen(null); setFound(null); setPanel({ is: "add", link }); };

  // The keys work wherever the page has the keyboard, and never while something is being typed.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    const target = e.target as HTMLElement;
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    if (target !== document.body && !root.current?.contains(target)) return;
    if (target.closest(".confirm")) return;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName);
    if (e.key === "Escape") {
      if (panel?.is === "add") closeAdd();
      else if (panel?.is === "list") closeList();
      else if (open) closePerson();
      else if (find) { setFind(""); target.blur(); }
      else { setGroup(null); sky.current?.home(); }
      return;
    }
    if (typing || panel || open) return;
    if (e.key === "/") { e.preventDefault(); root.current?.querySelector<HTMLInputElement>(".sky-search input")?.focus(); }
    else if (e.key.startsWith("Arrow")) {
      e.preventDefault();
      sky.current?.pan(e.key === "ArrowLeft" ? 60 : e.key === "ArrowRight" ? -60 : 0, e.key === "ArrowUp" ? 60 : e.key === "ArrowDown" ? -60 : 0);
    } else if (e.key === "+" || e.key === "=" || e.key === "-") sky.current?.zoom(e.key === "-" ? 1 / 1.2 : 1.2);
  };
  useEffect(() => {
    const listen = (e: KeyboardEvent): void => keys.current(e);
    addEventListener("keydown", listen);
    return () => removeEventListener("keydown", listen);
  }, []);

  const covered = panel?.is === "list";
  const adding = panel?.is === "add" ? (found ? "found" : "typing") : null;

  return (
    <div className="contacts" ref={root} data-open={open ? "" : undefined} data-adding={adding ?? undefined} data-list={covered ? "" : undefined}>
      <header className="sky-head">
        <a className="round sky-back" href="#/" aria-label="Back to chats"><Icon name="left" size={18} /></a>
        <h1>Contacts</h1>
        <div className="sky-search" hidden={!contacts.length}>
          <Icon name="search" />
          <input type="search" aria-label="Find a contact" placeholder="Find someone" autoComplete="off" spellCheck={false} value={find}
            onChange={(e) => { setFind(e.target.value); setOpen(null); }}
            onKeyDown={(e) => { if (e.key === "Enter" && match) openPerson(match); }} />
        </div>
        <span className="sr-only" role="status">{hits && (hits.size ? `${hits.size} found` : "No contact by that name")}</span>
        <button type="button" data-back="list" aria-label="Show contacts as a list" onClick={() => { setOpen(null); setPanel({ is: "list" }); }}>
          <span className="head-icon" aria-hidden="true">≡</span><span className="head-word">List</span>
        </button>
        <button type="button" className="primary" data-back="add" aria-label="Add friend" onClick={() => openAdd()}>
          <Icon name="plus" /><span className="head-word">Add friend</span>
        </button>
      </header>

      <Sky
        me={me} contacts={contacts} requests={requests} asked={asked} ready={!!data} handle={sky}
        waiting={waits.length > 0 && !open && !panel} open={person?.userId ?? null} adding={adding} found={found?.userId ?? null}
        covered={covered} hits={hits} match={match} group={group}
        onOpen={openPerson}
        onRequest={(id) => {
          const i = waits.findIndex((w) => w.item.person.userId === id);
          if (i < 0) return;
          setWaitAt(i);
          queueMicrotask(() => root.current?.querySelector<HTMLElement>(".waiting .primary")?.focus());
        }}
        onAsked={() => setSaid({ text: "Asked. Faint until they accept.", round: ++round.current, focus: false })}
        onGroup={(id) => setGroup((was) => (was === id ? null : id))}
        onBlank={() => { if (open) closePerson(); else if (panel?.is === "add") closeAdd(); else setGroup(null); }}
      />

      <div className="sky-notes">
        {!online && <Notice tone="warn">You are offline. Nothing can be sent until the connection is back.</Notice>}
        {people.stream === "reconnecting" && <Notice tone="warn">Live updates are interrupted. What you see may be out of date.</Notice>}
        <Failure error={action.error} what={what} />
        <Failure error={people.error} what="Your contacts" />
        {!!people.error && <button type="button" onClick={people.reload}>Try again</button>}
        {!data && people.loading && <p className="muted" role="status">Reading your contacts…</p>}
        <div role="status">{said && <p className="sky-said" key={said.round} tabIndex={-1} ref={mark}>{said.text}</p>}</div>
        {joined && <p><a className="button" href={`#/g/${joined.groupId}/chat`}>Open <bdi>{joined.groupName}</bdi></a></p>}
      </div>

      {empty && !panel && (
        <div className="sky-empty">
          <h2>Your sky is waiting</h2>
          <p>Add someone by their exact @username, or send them your link.</p>
          <div>
            <Pill kind="pri" onClick={() => openAdd()}>Add a friend</Pill>
            <Pill kind="sur" onClick={() => openAdd(true)}>Copy invite link</Pill>
          </div>
        </div>
      )}
      {data && waits.length > 0 && !open && !panel && <Waiting waits={waits} at={at} busy={busy} actions={actions} onNext={() => setWaitAt((at + 1) % waits.length)} />}
      {person && !panel && <Card person={person} last={last} sent={data!.sentInvitations} busy={busy} actions={actions} onClose={closePerson} />}
      {panel?.is === "add" && (
        <AddFriend me={me} online={online} busy={busy} actions={actions} version={version} withLink={panel.link} onFound={setFound} onClose={closeAdd} />
      )}
      {panel?.is === "list" && data && (
        <List data={data} contacts={contacts} waits={waits} busy={busy} actions={actions} lastOf={(p) => lastOf(p)?.text ?? null} onOpen={openPerson} onClose={closeList} />
      )}
    </div>
  );
}
