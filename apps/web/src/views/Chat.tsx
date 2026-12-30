import { Fragment, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { ChatEvent } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { AssistantOn, WishesOn } from "../lib/assistant.ts";
import { coinsOf, MODE_NAME, type Mode } from "../lib/asset-groups.ts";
import { useGroupMode } from "../lib/group-look.ts";
import { InvitedNames } from "../lib/invited.ts";
import { dateTime, shortTime } from "../lib/network.ts";
import { chatLines, describeEvent, eventAction, messageText } from "../lib/events.ts";
import { GoalCard } from "./goals/GoalCard.tsx";
import { isErased, isNotice } from "../lib/leaving.ts";
import type { StreamState } from "../lib/stream.ts";
import type { Names } from "../types.ts";
import { Composer, Unsent, useOutbox, type Caret } from "../ui/Conversation.tsx";
import { CoinMark } from "../ui/Coin.tsx";
import { Avatar } from "../ui/icons.tsx";
import { isMoneyEvent, MoneyCard } from "../ui/MoneyCard.tsx";
import { Differ } from "./assistant/Differ.tsx";
import { useBills } from "./split/Bills.tsx";
import { useSync } from "./assistant/useSync.tsx";
import { Bubble } from "./leaving/Bubble.tsx";
import { chatWords, dropChatWords } from "./private/chat-words.ts";
import "../styles/chat.css";

export function Chat({ groupId, events, names, me, colours, onPosted, panel = false, stream = "live", quiet = false, lead }: {
  groupId: string; events: readonly ChatEvent[]; names: Names; me: string; colours?: ReadonlyMap<string, number>; onPosted: (event: ChatEvent) => void;
  /** In the group's page the messages scroll on their own, so the page does not move under the reader. */
  panel?: boolean;
  /** Until the stream is live, no messages does not mean that there are none. */
  stream?: StreamState;
  /** The messages are behind the orbit: they cannot be reached until it closes. */
  quiet?: boolean;
  /** A picture at the start of the message box. */
  lead?: ReactNode;
}) {
  /** Told the id of a message once the server has it, by the key it was sent with. */
  const told = useRef(new Map<string, (messageId: string) => void>());
  const { outbox, send } = useOutbox(async (text, key) => {
    const event = await api("postMessage", { params: { id: groupId }, body: { text }, key });
    onPosted(event);
    told.current.get(key)?.(event.id);
    told.current.delete(key);
  });
  // The words in the box are kept here, so that they stay when Sync's box takes this one's place.
  const [draft, setDraft] = useState(() => chatWords(groupId));
  useEffect(() => dropChatWords(groupId), [groupId]);
  const caret = useRef<Caret | null>(null);
  const mode = useGroupMode(groupId);
  const invited = useContext(InvitedNames);
  const end = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  // Null where Sync's AI is off: then this page is what it was without it.
  const sync = useSync({
    enabled: useContext(AssistantOn), groupId, events, names, me, stream, lead, list,
    draft, setDraft, caret,
    send: (text, posted) => {
      const key = crypto.randomUUID();
      told.current.set(key, posted);
      void send({ key, text, error: null });
    },
  });
  const wishes = useContext(WishesOn);
  // No bills until it is known who is here.
  const bills = useBills({ place: colours ? { groupId } : null, me, revision: String(events.length), people: [...colours?.keys() ?? []].filter((id) => id !== me).map((id) => ({ userId: id, name: names(id) })) });
  const [marksGrown, setMarksGrown] = useState("");
  useEffect(() => {
    if (!panel) end.current?.scrollIntoView?.({ block: "end" });
    else if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [events.length, outbox.length, bills.count, panel, sync?.grown, sync?.onlyMe, marksGrown]);
  // A reader at the newest message stays there when the room for messages changes, as when a row appears above them.
  useEffect(() => {
    const element = list.current;
    if (!panel || !element || typeof ResizeObserver !== "function") return;
    let atEnd = true;
    const scrolled = (): void => { atEnd = element.scrollHeight - element.clientHeight - element.scrollTop < 24; };
    const observer = new ResizeObserver(() => { if (atEnd) element.scrollTop = element.scrollHeight; });
    element.addEventListener("scroll", scrolled, { passive: true });
    observer.observe(element);
    return () => { element.removeEventListener("scroll", scrolled); observer.disconnect(); };
  }, [panel]);

  return (
    <div className="chat" data-only-me={sync?.onlyMe ? "" : undefined}>
      {/* Everything below is rendered as text. No message content is ever parsed as markup or turned into a link. */}
      <div className="chat-log" role="log" aria-label="Group messages" hidden={sync?.onlyMe}>
      <ol ref={list} className="messages" tabIndex={panel ? 0 : undefined} inert={quiet}>
        {events.length === 0 && bills.count === 0 && <li className="empty">{stream === "live" ? "No messages yet. Say what the group should aim for."
          : stream === "connecting" ? "Reading the messages…" : "The messages cannot be read right now."}</li>}
        {/* A transaction's earlier states would read as its state now: only the last is shown. */}
        {bills.weave(chatLines(events), (event) => event.seq, (event) => {
          // Who left or was removed reads as a line of the group's, not as somebody's message.
          const text = isNotice(event) ? null : messageText(event);
          if (event.kind === "TX_STATE" && eventAction(event) === "GOAL_CREATE") {
            return <GoalCard key={event.seq} groupId={groupId} event={event} names={names} me={me} fallback={<li className="system"><span>{describeEvent(event, names)}</span></li>} />;
          }
          if (isMoneyEvent(event)) return <MoneyCard key={event.seq} event={event} names={names} />;
          if (mode && startedGroup(event)) return <Started key={event.seq} mode={mode} who={event.actor === me ? "You" : names(event.actor)} />;
          return text === null ? (
            <li key={event.seq} className="system">
              <span>{isNotice(event) ? messageText(event) : describeEvent(event, names)}</span>
              <time dateTime={event.occurredAt} title={dateTime(event.occurredAt)}>{shortTime(event.occurredAt)}</time>
            </li>
          ) : (
            <Fragment key={event.seq}>
            <li className={event.actor === me ? "message mine" : "message"} data-event={sync?.ready ? event.id : undefined}>
              <Avatar name={names(event.actor)} seed={event.actor} hue={colours?.get(event.actor)} />
              <div className="meta">
                <bdi className="author">{names(event.actor)}</bdi>
                <time dateTime={event.occurredAt} title={dateTime(event.occurredAt)}>{shortTime(event.occurredAt)}</time>
              </div>
              <Bubble text={text} erased={isErased(event)}
                erase={event.actor === me && !isErased(event) ? { groupId, id: event.id, seq: event.seq, onErased: onPosted } : null} />
            </li>
            {sync?.after(event)}
            </Fragment>
          );
        })}
        {invited.length > 0 && <li className="invited"><span>Invited <bdi>{listed(invited)}</bdi>. Waiting for them to accept.</span></li>}
        <Unsent outbox={outbox} onRetry={(message) => void send(message)} />
        {bills.starts}
        {wishes && <Differ key={groupId} groupId={groupId} events={events} stream={stream} onGrown={setMarksGrown} />}
        {sync?.tail}
      </ol>
      </div>
      <div ref={end} className="chat-end" />
      {sync?.onlyMe && sync.privateChat}
      {sync ? sync.composer : <Composer placeholder="Message the group" lead={lead} held={{ value: draft, onChange: setDraft, caret }} onSend={(text) => void send({ key: crypto.randomUUID(), text, error: null })} />}
    </div>
  );
}

const startedGroup = (event: ChatEvent): boolean => event.kind === "MEMBER_JOINED" && (event.payload as { role?: unknown }).role === "CREATOR";
const listed = (names: readonly string[]): string =>
  (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]!);

/** The group's first line, with the coins it was made to hold. */
function Started({ mode, who }: { mode: Mode; who: string }) {
  return (
    <li className="started">
      <span className="started-coins" aria-hidden="true">{coinsOf(mode).map((coin) => <CoinMark key={coin} coin={coin} size={30} />)}</span>
      <span><bdi>{who}</bdi> started the group. It holds {mode === "MIXED" ? "USDC and XLM" : MODE_NAME[mode]}.</span>
    </li>
  );
}
