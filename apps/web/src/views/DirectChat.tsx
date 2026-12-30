/**
 * Two contacts, the same look as the group chat, with the person beside it on a wide screen. Messages are plain text and nothing is parsed out of them. Money cards
 * come from the server beside the messages, never from their words.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ChatMessage, Profile } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { dateTime, shortTime } from "../lib/network.ts";
import { useOnline } from "../lib/online.ts";
import { amountText, loadCards, requestStatus, type Card } from "../lib/requests.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import { Broken, Failure, Notice, StatusTag } from "../ui/components.tsx";
import { Confirm } from "../ui/Confirm.tsx";
import { Composer, Unsent, useOutbox } from "../ui/Conversation.tsx";
import { Icon } from "../ui/icons.tsx";
import { ExampleNotice } from "../ui/PayParts.tsx";
import { callName, Face, Names } from "../ui/Person.tsx";
import { ReceiptCard, RequestCard, RequestForm } from "../ui/RequestCards.tsx";
import { Bubble } from "./leaving/Bubble.tsx";
import { useBills } from "./split/Bills.tsx";
import { chatWords, dropChatWords } from "./private/chat-words.ts";
import { WhoSees } from "./who-sees/WhoSees.tsx";
import { blockQuestion, removeQuestion } from "./People.tsx";
import "../styles/chat.css";
import "../styles/people.css";

export const CLOSED = "You cannot message this person.";
const PAGE = 500;

const merge = (list: readonly ChatMessage[], more: readonly ChatMessage[]): ChatMessage[] =>
  [...new Map([...list, ...more].map((m) => [m.seq, m])).values()].sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));

export function DirectChat({ chatId, me, people }: { chatId: string; me: string; people: PeopleLive }) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [open, setOpen] = useState<boolean | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [round, setRound] = useState(0);
  const chat = people.data?.chats.find((c) => c.chatId === chatId) ?? null;
  const person = chat?.person ?? people.data?.contacts.find((c) => c.chatId === chatId) ?? null;
  // Either answer may close the chat first.
  const closed = chat?.open === false || open === false;
  const [ready] = useState(() => chatWords(chatId));
  useEffect(() => dropChatWords(chatId), [chatId]);
  const heading = useRef<HTMLHeadingElement>(null);
  const end = useRef<HTMLDivElement>(null);
  // Braces: an effect must hand back nothing or a cleanup, and browsers answer some of these calls with a value.
  useEffect(() => { heading.current?.focus(); }, []);

  const { listen } = people;
  useEffect(() => listen((message) => { if (message.chatId === chatId) setMessages((list) => merge(list, [message])); }), [listen, chatId]);

  // Read again when the list says there is something newer than what is on screen.
  const newest = chat?.lastSeq ?? "0";
  // How far the last completed read got. A live message on screen says nothing about what came before it.
  const have = useRef("0");
  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      let after = have.current;
      for (;;) {
        const page = await api("chatMessages", { params: { id: chatId }, query: { after, limit: String(PAGE) }, signal: abort.signal });
        if (abort.signal.aborted) return;
        setMessages((list) => merge(list, page.messages));
        setOpen(page.open);
        setError(null);
        const last = page.messages.at(-1)?.seq;
        if (last) have.current = last;
        if (page.messages.length < PAGE || !last) return;
        after = last;
      }
    })().catch((failure: unknown) => { if (!abort.signal.aborted) setError(failure); });
    return () => abort.abort();
  }, [chatId, newest, chat?.open, round]);

  const read = useRef("0");
  const mark = useCallback(() => {
    const seq = messages.at(-1)?.seq;
    if (!seq || document.visibilityState !== "visible" || BigInt(seq) <= BigInt(read.current)) return;
    read.current = seq;
    void api("readChat", { params: { id: chatId }, body: { seq } }).then(people.reload, () => { read.current = "0"; });
  }, [messages, chatId, people.reload]);
  useEffect(() => {
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [mark]);

  const { outbox, send } = useOutbox(async (text, key) => {
    try {
      const message = await api("postChatMessage", { params: { id: chatId }, body: { text }, key });
      setMessages((list) => merge(list, [message]));
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.code === "CANNOT_MESSAGE") { setOpen(false); people.reload(); }
      throw failure;
    }
  });

  // Older cards change as requests move on, so they are all read again; a change on the stream moves the revision.
  const cards = useResource(`cards-${chatId}`, (signal) => loadCards(chatId, signal), 15000, people.data?.cursor ?? "");
  const [asking, setAsking] = useState(false);
  const cardsOff = cards.error instanceof ApiFailure && cards.error.code === "CAPABILITY_UNAVAILABLE";
  const other = chat?.person.userId ?? person?.userId ?? null;
  const shown = cards.data ?? [];
  const bills = useBills({ place: !closed && !!cards.data && other && person ? { chatId, personId: other } : null, me,
    people: person && other ? [{ userId: other, name: callName(person) }] : [], revision: people.data?.cursor ?? "" });
  useEffect(() => { end.current?.scrollIntoView?.({ block: "end" }); }, [messages.length, outbox.length, shown.length, bills.count, asking]);
  const rows = interleave(messages, shown);

  const gone = error instanceof ApiFailure && error.code === "RESOURCE_NOT_FOUND";
  const money = !gone && !!cards.data && !!other && !closed;
  return (
    <div className="direct">
      <div className="direct-main">
        <header className="direct-head">
          <a className="direct-back" href="#/people" aria-label="Back to Contacts"><Icon name="left" size={18} /></a>
          <div className="direct-who">
            {person && <Face person={person} size={40} />}
            <h1 ref={heading} tabIndex={-1}>{person ? <Names person={person} /> : "Direct chat"}</h1>
            <span className="badge direct-testnet">Testnet</span>
          </div>
          <p className="muted">Messages here are stored on this server and are not end-to-end encrypted.</p>
          {person && !gone && <WhoSees about={{ kind: "contact", name: person.displayName, open: !closed }} />}
        </header>
        <div className="direct-scroll" tabIndex={0}>
          <div className="direct-column">
            {people.stream === "reconnecting" && <Notice tone="warn">Live updates are interrupted. What you see may be out of date.</Notice>}
            {gone ? <p role="alert">This chat is not here, or it is not yours.</p> : <>
              <Failure error={error} what="The messages" />
              {!!error && <button type="button" onClick={() => setRound((n) => n + 1)}>Try again</button>}
              {shown.length > 0 && <ExampleNotice />}
              <div className="chat">
                <div className="chat-log" role="log" aria-label="Direct messages">
                  <ol className="messages">
                    {messages.length === 0 && shown.length === 0 && bills.count === 0 && !error && <li className="empty">{open === null ? "Reading the messages…" : "No messages yet."}</li>}
                    {bills.weave(rows, (row) => row.message?.seq ?? null, ({ message: m, card }) => (!m ? <MoneyItem key={`card-${card.id}`} card={card} people={people} onChange={cards.reload} /> :
                      <li key={m.seq} className={m.senderId === me ? "message mine" : "message"}>
                        {m.senderId !== me && person && <Face person={person} size={32} />}
                        <div className="meta">
                          {m.senderId === me ? <span className="sr-only">You</span>
                            : person && <bdi className="author">{person.displayName}</bdi>}
                          <time dateTime={m.sentAt} title={dateTime(m.sentAt)}>{shortTime(m.sentAt)}</time>
                        </div>
                        <Bubble text={m.text} erased={!!m.erased} erase={m.senderId === me && !m.erased
                            ? { chatId, id: m.id, seq: m.seq, onErased: (erased: ChatMessage) => setMessages((list) => merge(list, [erased])) } : null} />
                      </li>
                    ))}
                    <Unsent outbox={outbox} onRetry={(message) => void send(message)} />
                    {bills.starts}
                  </ol>
                </div>
                <div ref={end} className="chat-end" />
              </div>
            </>}
          </div>
        </div>
        {!gone && (
          <div className="direct-foot">
            <div className="direct-column">
              {!!cards.error && !cardsOff && <Notice tone="warn">Requests and payments in this chat could not be read just now.</Notice>}
              {money && (
                <div className="ask-bar">
                  <button type="button" aria-expanded={asking} onClick={() => setAsking((a) => !a)}>Request money</button>
                  <a className="button" href={`#/wallet/send/${other}`}>Send money</a>
                </div>
              )}
              {asking && money && <RequestForm personId={other} onSent={() => { setAsking(false); cards.reload(); }} />}
              {/* A chat that could not be read at all offers nothing to write in. */}
              {closed ? <p className="closed" role="status">{CLOSED}</p>
                : error && open === null ? null
                : <Composer initial={ready} placeholder="Write a message" onSend={(text) => void send({ key: crypto.randomUUID(), text, error: null })} />}
            </div>
          </div>
        )}
      </div>
      {person && !gone && (
        <PersonPanel person={person} people={people} cards={cards.data} money={money ? other : null}
          asking={asking} onAsk={() => setAsking((a) => !a)} />
      )}
    </div>
  );
}

/** Beside a wide screen's chat: who this is, what can be done, and the requests still open between the two. */
function PersonPanel({ person, people, cards, money, asking, onAsk }: {
  person: Profile; people: PeopleLive; cards: readonly Card[] | null; money: string | null; asking: boolean; onAsk: () => void;
}) {
  const action = useAction();
  const online = useOnline();
  const [said, setSaid] = useState("");
  const [what, setWhat] = useState("That");
  const mark = useRef<HTMLParagraphElement>(null);
  const contact = !!people.data?.contacts.some((c) => c.userId === person.userId);
  const blocked = !!people.data?.blocked.some((c) => c.userId === person.userId);
  const open = (cards ?? []).flatMap((c) => (c.request && ["open", "paying", "attention"].includes(c.request.state) ? [c.request] : []));
  const name = callName(person);
  const act = async (label: string, request: unknown, work: (key: string) => Promise<string>): Promise<void> => {
    setWhat(label);
    setSaid("");
    const done = await action.run(request, work);
    if (done === undefined) return;
    setSaid(done);
    people.reload();
    mark.current?.focus();
  };
  const busy = action.busy || !online;

  return (
    <aside className="direct-side" aria-label={`About ${name}`}>
      <div className="side-who">
        <Face person={person} size={96} />
        <Names person={person} />
      </div>
      {money && (
        <div className="side-money">
          <a className="pill pill-pri" href={`#/wallet/send/${money}`} aria-label={`Send money to ${name}`}>Send money</a>
          <button type="button" aria-label={`Request money from ${name}`} aria-expanded={asking} onClick={onAsk}>Request money</button>
        </div>
      )}
      {cards && (
        <section className="side-open" aria-label="Open requests between you">
          <h2>Open requests</h2>
          {open.length === 0 ? <p className="muted">No open requests between you.</p> : (
            <ul>
              {open.map((r) => (
                <li key={r.id}>
                  <a href={`#/wallet/requests/${r.id}`}>
                    <span><span className="muted">{r.direction === "OUTGOING" ? "To" : "From"}</span> <Broken text={amountText(r.assetId, r.amountAtoms)} /></span>
                    <StatusTag status={requestStatus(r).status} label={requestStatus(r).label} />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <div className="side-end">
        <p className="done" role="status" tabIndex={-1} ref={mark}>{said}</p>
        <Failure error={action.error} what={what} />
        {blocked ? (
          <button type="button" disabled={busy} aria-label={`Unblock ${name}`} onClick={() => void act("Unblocking", ["unblock", person.userId], async (key) => {
            await api("unblockUser", { params: { userId: person.userId }, body: {}, key });
            return `Unblocked ${name}. You are not contacts again until one of you asks.`;
          })}>Unblock</button>
        ) : (
          <div className="person-actions">
            {contact && (
              <Confirm label="Remove" name={`Remove ${name}`} yes="Remove" disabled={busy} question={removeQuestion(person)}
                onYes={() => void act("Removing", ["remove", person.userId], async (key) => {
                  await api("removeContact", { params: { userId: person.userId }, body: {}, key });
                  return `Removed ${name}.`;
                })} />
            )}
            <Confirm label="Block" name={`Block ${name}`} yes="Block" disabled={busy} question={blockQuestion(person)}
              onYes={() => void act("Blocking", ["blockUser", person.userId], async (key) => {
                await api("blockUser", { params: { userId: person.userId }, body: {}, key });
                return `Blocked ${name}.`;
              })} />
          </div>
        )}
      </div>
    </aside>
  );
}

type Row = { message: ChatMessage; card?: never } | { message?: never; card: Card };

/** Each card after the message it followed. */
function interleave(messages: readonly ChatMessage[], cards: readonly Card[]): Row[] {
  const rows: Row[] = [];
  let next = 0;
  for (const message of messages) {
    while (next < cards.length && BigInt(cards[next]!.afterSeq) < BigInt(message.seq)) rows.push({ card: cards[next++]! });
    rows.push({ message });
  }
  return rows.concat(cards.slice(next).map((card) => ({ card })));
}

function MoneyItem({ card, people, onChange }: { card: Card; people: PeopleLive; onChange: () => void }) {
  let body: ReactNode = null;
  if (card.kind === "PAYMENT_FAILED") {
    body = (
      <article className="money-card hair failed-card" aria-label="A payment did not go through">
        <p><strong>A payment for a request did not go through.</strong></p>
        {card.intentId && <a className="link" href={`#/wallet/payments/${card.intentId}`}>See that payment</a>}
      </article>
    );
  } else if (card.kind === "REQUEST" && card.request) body = <RequestCard request={card.request} people={people} onChange={onChange} />;
  else if (card.receipt) body = <ReceiptCard receipt={card.receipt} people={people} />;
  return body && <li className="money-item">{body}</li>;
}
