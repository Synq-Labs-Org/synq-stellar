/**
 * The chats and the places, at the left of every page: groups with their orbs, people, and at the foot Contacts,
 * Wallet, Business and You. On a phone it is the first screen, and the foot is the bar at the bottom.
 * Every name and line of text here is from the server, and some of it from strangers: isolated, never markup.
 */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { LastMessage, Profile } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { useAction, type Resource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import type { Group, SessionResponse } from "../types.ts";
import { Failure } from "./components.tsx";
import { Avatar, Icon, type IconName } from "./icons.tsx";
import { useGroupLook } from "../lib/group-look.ts";
import { Orb } from "./Orb.tsx";
import { Face } from "./Person.tsx";
import "../styles/sidebar.css";

/** A panel that closes on Escape, on a click outside and when the address changes. */
function useMenu(): { open: boolean; toggle: () => void; close: () => void; box: RefObject<HTMLDivElement | null>; button: RefObject<HTMLButtonElement | null> } {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (): void => setOpen(false);
    const outside = (e: Event): void => {
      if (!box.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) close();
    };
    const escape = (e: KeyboardEvent): void => { if (e.key === "Escape") { close(); button.current?.focus(); } };
    addEventListener("hashchange", close);
    addEventListener("pointerdown", outside);
    addEventListener("keydown", escape);
    return () => { removeEventListener("hashchange", close); removeEventListener("pointerdown", outside); removeEventListener("keydown", escape); };
  }, [open]);
  return { open, toggle: () => setOpen((o) => !o), close: () => setOpen(false), box, button };
}

/** When, as short as a list needs: the time today, the day this week, otherwise the date. The full time is in the title. */
export function When({ at, now = new Date() }: { at: string; now?: Date }) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
  const shown = days <= 0 ? date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : days < 7 ? date.toLocaleDateString("en-GB", { weekday: "short" })
      : date.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  return <time className="chat-time" dateTime={at} title={dateTime(at)}>{shown}</time>;
}

function GroupOrb({ groupId }: { groupId: string }) {
  return <Orb look={useGroupLook(groupId)} size={36} />;
}

/** One chat in the list. The second line and the time show only where the server sends them. */
function ChatRow({ href, current, picture, name, line, at, unread = 0 }: {
  href: string; current: boolean; picture: ReactNode; name: string; line?: ReactNode; at?: string | null | undefined; unread?: number;
}) {
  return (
    <a className="chat-row" href={href} aria-current={current ? "page" : undefined}>
      <span className="chat-picture" aria-hidden="true">{picture}</span>
      <span className="chat-words">
        <bdi className="chat-name">{name}</bdi>
        {line && <span className="chat-line">{line}</span>}
      </span>
      {(at || unread > 0) && (
        <span className="chat-end">
          {at && <When at={at} />}
          {unread > 0 && <span className="count">{unread > 99 ? "99+" : unread}<span className="sr-only"> unread</span></span>}
        </span>
      )}
    </a>
  );
}

/** A list that could not be read says so quietly, so that it does not talk over what the page itself has to report. */
function Unread({ what, retry }: { what: string; retry: () => void }) {
  return <p className="side-note">{what} could not be read. <button type="button" className="link" onClick={retry}>Try again</button></p>;
}

function FootItem({ href, icon, current, label, count = 0, counted, word }: {
  href: string; icon: IconName; current: boolean; label: string; count?: number; counted?: string; word?: boolean;
}) {
  return (
    <a className="foot-item" href={href} aria-current={current ? "page" : undefined} // The name starts with what is written on the item, so that speaking it works; past 99 the exact number follows.
      aria-label={counted && count ? `${label}, ${count > 99 ? `99+ ${counted} (${count})` : `${count} ${counted}`}` : undefined}>
      <Icon name={icon} size={18} />
      <span className={word ? "word" : undefined}>{label}</span>{" "}
      {count > 0 && <span className="count">{count > 99 ? "99+" : count}{!counted && <span className="sr-only"> new</span>}</span>}
    </a>
  );
}

export type ListedGroup = Group & { lastMessage?: LastMessage | null | undefined };

export function Sidebar({ session, groups, people, groupId, chatId, at, photo, business = null, notices = 0, onSignOut }: {
  session: SessionResponse;
  groups: Resource<{ groups: ListedGroup[] }>;
  people: PeopleLive;
  /** The group and the direct chat on screen. */
  groupId: string | null;
  chatId: string | null;
  /** Which other place is on screen. */
  at: "contacts" | "wallet" | "business" | "account" | "security" | "services" | null;
  photo: Profile | null;
  /** Null where the server has no invoicing, so no link is shown. */
  business?: { pending?: boolean } | null;
  /** Unread notices about requests for money. */
  notices?: number;
  onSignOut: () => void;
}) {
  const [find, setFind] = useState("");
  const mine = useMenu();
  const logout = useAction();

  const wanted = find.trim().toLocaleLowerCase();
  const matches = (...names: (string | null | undefined)[]): boolean => !wanted || names.some((n) => n?.toLocaleLowerCase().includes(wanted));
  const listed = groups.data?.groups;
  // Newest message first; the groups without one follow, in the order the server gave.
  const shownGroups = listed?.filter((g) => matches(g.name)).sort((a, b) => (b.lastMessage?.at ?? "").localeCompare(a.lastMessage?.at ?? ""));
  const chats = people.data && [...people.data.chats].sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""));
  const shownChats = chats?.filter((c) => matches(c.person.displayName, c.person.username));
  const username = photo?.username ?? session.user.username;

  return (
    <header className="sidebar">
      <div className="side-brand">
        <a className="wordmark" href="#/">Sync</a>
        <span className="badge">Testnet</span>
      </div>
      <div className="side-search">
        <Icon name="search" />
        <input type="search" aria-label="Search chats" placeholder="Search chats" value={find} onChange={(e) => setFind(e.target.value)} />
      </div>

      <div className="side-scroll">
        <nav aria-label="Groups">
          <div className="side-label">
            <h2>Groups</h2>
            <a className="side-add" href="#/new" aria-label="Start a new group"><Icon name="plus" /></a>
          </div>
          {shownGroups?.map((g) => (
            <ChatRow key={g.id} href={`#/g/${g.id}/chat`} current={g.id === groupId} name={g.name}
              picture={<GroupOrb groupId={g.id} />}
              line={g.lastMessage && <><bdi>{g.lastMessage.senderName}</bdi>: <bdi>{g.lastMessage.text}</bdi></>}
              at={g.lastMessage?.at} />
          ))}
          {!!groups.error && <Unread what="Your groups" retry={groups.reload} />}
          {groups.loading && !listed && <p className="side-note" role="status">Reading your groups…</p>}
          {listed?.length === 0 && <p className="side-note">No groups yet</p>}
          {!!listed?.length && shownGroups?.length === 0 && <p className="side-note">No group matches</p>}
        </nav>

        <nav aria-label="People">
          <div className="side-label">
            <h2>People</h2>
            <a className="side-add" href="#/people" aria-label="Add a friend"><Icon name="plus" /></a>
          </div>
          {shownChats?.map((c) => (
            <ChatRow key={c.chatId} href={`#/people/chat/${c.chatId}`} current={c.chatId === chatId} name={c.person.displayName}
              picture={c.person.photo !== null ? <Face person={c.person} size={36} /> : <Avatar name={c.person.displayName} seed={c.person.userId} size={36} />}
              line={c.lastMessage && <bdi>{c.lastMessage.text}</bdi>}
              at={c.lastMessage?.at ?? c.lastAt} unread={c.unread} />
          ))}
          {!!people.error && <Unread what="Your chats with people" retry={people.reload} />}
          {people.loading && !people.data && <p className="side-note" role="status">Reading your chats…</p>}
          {chats?.length === 0 && <p className="side-note">No chats with people yet</p>}
          {!!chats?.length && shownChats?.length === 0 && <p className="side-note">No person matches</p>}
        </nav>
      </div>

      <div className="side-foot">
        <nav aria-label="Main">
          <FootItem href="#/people" icon="people" label="Contacts" current={at === "contacts"} count={people.data?.unread.requests ?? 0} counted="waiting" />
          <FootItem href="#/wallet" icon="wallet" label="Wallet" current={at === "wallet"} count={notices} word />
          {/* Until the server has said, its place is held, so that nothing moves when the link arrives. */}
          {business && (business.pending
            ? <span className="foot-item held-place" aria-hidden="true"><Icon name="business" size={18} /><span className="word">Business</span></span>
            : <FootItem href="#/business" icon="business" label="Business" current={at === "business"} word />)}
          <button type="button" ref={mine.button} className="foot-item" aria-label="You, your account" aria-haspopup="true" aria-expanded={mine.open} aria-controls="account-menu" onClick={mine.toggle}>
            <Icon name="key" size={18} /><span>You</span>
          </button>
        </nav>
        <div id="account-menu" ref={mine.box} className="menu" hidden={!mine.open}>
          <nav aria-label="Account and server">
            <p className="menu-me">
              {photo && photo.photo !== null ? <Face person={photo} size={36} /> : <Avatar name={session.user.displayName} seed={session.user.id} size={36} />}
              <span className="menu-names"><bdi>{session.user.displayName}</bdi>{username && <bdi className="muted">@{username}</bdi>}</span>
            </p>
            {/* A link to where one already is changes no address, so the menu closes on the click itself. */}
            <a href="#/account" onClick={mine.close} aria-current={at === "account" ? "page" : undefined}>Account and passkeys</a>
            <a href="#/security" onClick={mine.close} aria-current={at === "security" ? "page" : undefined}>Security</a>
            <a href="#/services" onClick={mine.close} aria-current={at === "services" ? "page" : undefined}>Services</a>
            <button type="button" disabled={logout.busy} onClick={() => void logout.run("logout", async (key) => {
              await api("authLogout", { body: {}, key });
              onSignOut();
            })}>Sign out</button>
          </nav>
          <Failure error={logout.error} what="Signing out" />
        </div>
      </div>
    </header>
  );
}
