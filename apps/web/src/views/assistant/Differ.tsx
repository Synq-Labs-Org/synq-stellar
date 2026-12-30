/**
 * "You two differ": where members' own words give different figures for one rule, each sees every mark and moves only
 * their own. A mark is no vote or signature, and nothing here proposes or signs: equal marks can fill the rules form,
 * which a person still reads and saves. It works with the AI off.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { AssistantMarks, ChatEvent } from "@sync-stellar/schemas";
import { assistant, onMemoryNews, type MarkCoin } from "../../lib/assistant.ts";
import { ApiFailure } from "../../lib/api.ts";
import { draftHref } from "../../lib/draft.ts";
import { isErased } from "../../lib/leaving.ts";
import { explain } from "../../lib/messages.ts";
import { dateTime, shortTime } from "../../lib/network.ts";
import type { StreamState } from "../../lib/stream.ts";
import "../../styles/assistant.css";

type Card = AssistantMarks["cards"][number];
type Mark = Card["marks"][number];
/** As long as a hand rests before the move is sent. */
export const SETTLE_MS = 700;
/** For a line the stream missed, while a card is shown. */
export const MARKS_POLL_MS = 15_000;

const percent = (bps: number): string => `${bps / 100}%`;
/** The card as it stands, so that a hidden "You agree" comes back when anything on it changes. */
const shape = (card: Card): string => card.marks.map((m) => `${m.who.id}:${m.bps}:${m.revision}`).join();
const hiddenKey = (groupId: string, coin: MarkCoin): string => `sync.marks.hidden.${groupId}.${coin}`;
const hidden = (groupId: string, card: Card): boolean => {
  try { return card.agreed && localStorage.getItem(hiddenKey(groupId, card.coin)) === shape(card); } catch { return false; }
};
const sayFailure = (failure: unknown): string => explain(failure instanceof ApiFailure ? failure.code : "CLIENT");
/** The server did not say it refused: what was asked may have happened. */
const lost = (failure: unknown): boolean => !(failure instanceof ApiFailure && failure.refused);

export function Differ({ groupId, events, stream, onGrown }: {
  groupId: string; events: readonly ChatEvent[]; stream: StreamState;
  /** Told when what is shown under the messages changes in size. */
  onGrown?: ((shown: string) => void) | undefined;
}) {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [failed, setFailed] = useState<"offline" | "unread" | null>(null);
  const [round, setRound] = useState(0);
  const [, setHides] = useState(0);
  const waiting = useRef<(() => void)[]>([]);
  const again = useCallback(() => setRound((n) => n + 1), []);
  /** Reads anew, and ends when the answer is in. */
  const reread = useCallback(() => new Promise<void>((done) => { waiting.current.push(done); again(); }), [again]);
  const erased = events.filter(isErased).length;

  useEffect(() => {
    const abort = new AbortController();
    const told = (): void => { for (const done of waiting.current.splice(0)) done(); };
    assistant.marks(groupId, abort.signal).then(
      (value) => { if (!abort.signal.aborted) { setCards(value.on ? value.cards : []); setFailed(null); told(); } },
      () => { if (!abort.signal.aborted) { setFailed(navigator.onLine === false ? "offline" : "unread"); told(); } });
    return () => abort.abort();
  }, [groupId, round, events.length, erased, stream]);

  useEffect(() => onMemoryNews((news) => { if (news.groupId === groupId || news.groupId === null) again(); }), [groupId, again]);
  useEffect(() => {
    const offline = (): void => setFailed("offline");
    window.addEventListener("offline", offline);
    window.addEventListener("online", again);
    return () => { window.removeEventListener("offline", offline); window.removeEventListener("online", again); };
  }, [again]);

  const shownCards = (cards ?? []).filter((card) => !hidden(groupId, card));
  const any = shownCards.length > 0;
  useEffect(() => {
    if (!any) return;
    const timer = setInterval(again, MARKS_POLL_MS);
    return () => clearInterval(timer);
  }, [any, again]);
  const grown = shownCards.map((c) => `${c.coin}:${c.marks.length}`).join() + (failed ?? "");
  useEffect(() => { onGrown?.(grown); }, [grown, onGrown]);

  // Nothing is drawn while it is first read: a group with no card shows none, and no line that comes and goes.
  if (cards === null) {
    return failed ? (
      <li className="sync-note-row">
        <p className="sync-warn" role="alert">{failed === "offline" ? "You are offline. " : ""}Whether you differ is not known. <button type="button" className="link" onClick={again}>Try again</button></p>
      </li>
    ) : null;
  }
  return (
    <>
      {shownCards.map((card, i) => (
        <li key={card.coin} className="sync-note-row sync-differ-row">
          <MarkCard card={card} groupId={groupId} first={i === 0} stale={failed} reread={reread} again={again}
            onHide={() => {
              try { localStorage.setItem(hiddenKey(groupId, card.coin), shape(card)); } catch { /* It stays. */ }
              setHides((n) => n + 1);
            }} />
        </li>
      ))}
    </>
  );
}

function title(card: Card): string {
  const mine = card.marks.some((m) => m.mine);
  if (card.agreed) return mine ? "You agree" : "They agree";
  return !mine ? "They differ" : card.marks.length === 2 ? "You two differ" : "You differ";
}

function MarkCard({ card, groupId, first, stale, reread, again, onHide }: {
  card: Card; groupId: string; first: boolean; stale: "offline" | "unread" | null; reread: () => Promise<void>; again: () => void; onHide: () => void;
}) {
  const slider = useId();
  const mine = card.marks.find((m) => m.mine);
  const others = card.marks.filter((m) => !m.mine);
  /** Where one's own hand has put the mark, until the server has it. */
  const [draft, setDraft] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  /** A move whose answer was lost, to be asked again with the same key. */
  const [unsure, setUnsure] = useState<{ bps: number; revision: number; key: string } | null>(null);
  const latest = useRef({ draft, revision: mine?.revision ?? 0 });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const sending = useRef(false);
  const keys = useRef(new Map<string, string>());
  latest.current.revision = mine?.revision ?? 0;
  useEffect(() => () => clearTimeout(timer.current), []);

  const settle = (bps: number | null): void => { latest.current.draft = bps; setDraft(bps); };

  async function send(asked?: { bps: number; revision: number; key: string }): Promise<void> {
    clearTimeout(timer.current);
    if (sending.current) return;
    const bps = asked?.bps ?? latest.current.draft;
    if (bps === null) return;
    sending.current = true;
    const move = asked ?? { bps, revision: latest.current.revision, key: crypto.randomUUID() };
    setNote(null);
    setUnsure(null);
    try {
      const reply = await assistant.moveMark(groupId, card.coin, move.bps, move.revision, move.key);
      if (!reply.ok) {
        settle(null);
        setNote(reply.reason === "CHANGED" ? "Your mark changed meanwhile. Look, then move it again."
          : reply.reason === "TOO_FAST" ? "Too many moves. Wait a minute." : reply.reason === "OFF" ? "Marks are switched off." : "Your mark is gone.");
      }
      await reread();
      sending.current = false;
      if (latest.current.draft === move.bps) settle(null);
      // Moved on while this one was on its way.
      // After the card has been drawn with its new number.
      else if (latest.current.draft !== null) timer.current = setTimeout(() => void send(), SETTLE_MS);
    } catch (failure) {
      sending.current = false;
      if (lost(failure)) { setUnsure(move); again(); } else { settle(null); setNote(sayFailure(failure)); again(); }
    }
  }

  const drag = (value: number): void => {
    settle(value * 100);
    setUnsure(null);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void send(), SETTLE_MS);
  };

  async function act(request: string, work: (key: string) => Promise<void>): Promise<void> {
    let key = keys.current.get(request);
    if (!key) keys.current.set(request, (key = crypto.randomUUID()));
    setBusy(true);
    setNote(null);
    try {
      await work(key);
      keys.current.delete(request);
    } catch (failure) {
      setNote(lost(failure) ? "Not known whether that was done. Press again to make sure." : sayFailure(failure));
      again();
    } finally {
      setBusy(false);
    }
  }

  const withdraw = () => act(`withdraw:${mine?.revision}`, async (key) => {
    clearTimeout(timer.current);
    settle(null);
    setUnsure(null);
    const reply = await assistant.withdrawMark(groupId, card.coin, key);
    if (!reply.ok) setNote("Your mark is already gone.");
    again();
  });
  const fill = () => act(`fill:${shape(card)}`, async (key) => {
    const reply = await assistant.fillFromMarks(groupId, card.coin, key);
    const href = reply.ref === null ? null : draftHref("RULES", groupId, reply.ref);
    if (href) location.hash = href;
    else { setNote(reply.reason === "CHANGED" ? "The marks changed. Look again." : "Sync cannot fill the form just now."); again(); }
  });

  const value = draft ?? mine?.bps ?? 0;
  const off = stale !== null;
  return (
    <section className="sync-card sync-differ" aria-label={`${title(card)}: cash kept back, ${card.coin}`}>
      <h3>{title(card)}</h3>
      <p className="sync-note">Cash kept back · {card.coin}{card.agreed ? ` · ${percent(card.marks[0]!.bps)}` : ""}</p>
      {first && <p className="sync-note">A mark is not a vote or a signature.</p>}
      {stale && <p className="sync-warn" role="alert">{stale === "offline" ? "You are offline." : "Cannot be read just now."} This is as last read. <button type="button" className="link" onClick={again}>Try again</button></p>}
      {mine && (
        <div className="sync-person">
          <label htmlFor={slider} className="sync-mark"><span>You{mine.movedAt ? " · moved" : ""}</span><b>{percent(value)}</b></label>
          <input id={slider} type="range" min={0} max={100} step={1} value={Math.round(value / 100)} disabled={off || busy}
            aria-label={`Your mark: cash kept back, ${card.coin}`} aria-valuetext={percent(value)}
            onChange={(e) => drag(Number(e.target.value))} onBlur={() => { if (draft !== null && !unsure) void send(); }} />
          <Said mark={mine} />
        </div>
      )}
      <ul>
        {others.map((mark) => (
          <li key={mark.who.id} className="sync-person">
            <p className="sync-mark"><span><bdi>{mark.who.name}</bdi>{mark.movedAt ? " · moved" : ""}</span><b>{percent(mark.bps)}</b></p>
            <span className="sync-track" aria-hidden="true"><span style={{ left: `${mark.bps / 100}%` }} /></span>
            {others.length > 3 ? <details><summary>Their words</summary><Said mark={mark} /></details> : <Said mark={mark} />}
          </li>
        ))}
      </ul>
      {unsure && <p className="sync-warn" role="alert">Not known whether your mark moved. <button type="button" className="link" onClick={() => void send(unsure)}>Try again</button></p>}
      {note && <p className="sync-warn" role="alert">{note}</p>}
      <div className="sync-row">
        {card.canFill && <button type="button" className="sync-again" disabled={off || busy || draft !== null} onClick={() => void fill()}>Fill the form</button>}
        {mine && <button type="button" className="sync-flag" disabled={off || busy} onClick={() => void withdraw()}>Take my mark back</button>}
        {card.agreed && <button type="button" className="sync-flag" onClick={onHide}>Hide</button>}
      </div>
    </section>
  );
}

function Said({ mark }: { mark: Mark }) {
  return (
    <figure className="sync-quote">
      <blockquote><bdi>{mark.words}</bdi></blockquote>
      <figcaption><span>Wrote <time dateTime={mark.saidAt} title={dateTime(mark.saidAt)}>{shortTime(mark.saidAt)}</time>
        {mark.movedAt && <> · moved <time dateTime={mark.movedAt} title={dateTime(mark.movedAt)}>{shortTime(mark.movedAt)}</time></>}</span></figcaption>
    </figure>
  );
}
