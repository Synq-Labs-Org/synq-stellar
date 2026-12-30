/**
 * What Sync took from the messages an answer read: whose words, quoted, and when. Only one's own can be kept, after
 * saying who will see them. Read when opened, each time, so that words that may no longer be read are not shown.
 */
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { AssistantUnderstood } from "@sync-stellar/schemas";
import { assistant, onMemoryNews, WishesOn } from "../../lib/assistant.ts";
import { ApiFailure } from "../../lib/api.ts";
import { explain } from "../../lib/messages.ts";
import { dateTime, shortTime } from "../../lib/network.ts";
import "../../styles/assistant.css";

type Item = AssistantUnderstood["items"][number];
const itemKey = (item: Item): string => `${item.messageId}|${item.topic}|${item.words}`;

export function Understood({ turnId, groupId }: { turnId: string; groupId: string }) {
  return useContext(WishesOn) ? <Button turnId={turnId} groupId={groupId} /> : null;
}

function Button({ turnId, groupId }: { turnId: string; groupId: string }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Item[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [choosing, setChoosing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const keys = useRef(new Map<string, string>());
  const again = useCallback(() => setRound((n) => n + 1), []);

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    assistant.understood(turnId, abort.signal).then(
      (value) => { if (!abort.signal.aborted) { setItems(value.items); setFailed(null); } },
      (failure) => {
        if (abort.signal.aborted) return;
        // Words read before may have been taken back since: none of them stay on the page.
        setItems(null);
        setFailed(navigator.onLine === false ? "You are offline." : explain(failure instanceof ApiFailure ? failure.code : "CLIENT"));
      });
    return () => abort.abort();
  }, [open, turnId, round]);
  useEffect(() => (open ? onMemoryNews(again) : undefined), [open, again]);

  const toggle = (): void => {
    setOpen(!open);
    setItems(null);
    setFailed(null);
    setChoosing(null);
    setNote(null);
  };

  /** Asked again after a lost answer, it has the same key. */
  async function remember(item: Item, forGroup: boolean): Promise<void> {
    const request = `${itemKey(item)}|${forGroup}`;
    let key = keys.current.get(request);
    if (!key) keys.current.set(request, (key = crypto.randomUUID()));
    setBusy(true);
    setNote(null);
    try {
      const reply = await assistant.rememberWish({ groupId: forGroup ? groupId : null, topic: item.topic, words: item.words, sourceMessageId: item.messageId }, key);
      keys.current.delete(request);
      setChoosing(null);
      if (!reply.ok) setNote(reply.reason === "TOO_MANY" ? "There is no room for another. Forget one first."
        : reply.reason === "NOT_FOUND" ? "Those words are gone." : reply.reason === "NOT_KEPT" || reply.reason === "TOO_LONG" ? "Sync doesn't keep this." : "Sync can't do this just now.");
      again();
    } catch (failure) {
      setNote(failure instanceof ApiFailure && failure.refused ? explain(failure.code) : "Not known whether it was kept. Press again to make sure.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sync-col sync-understood">
      <button type="button" className="sync-flag" aria-expanded={open} onClick={toggle}>What I understood</button>
      {open && (
        <>
          {failed ? <p className="sync-warn" role="alert">Not known. {failed} <button type="button" className="link" onClick={again}>Try again</button></p>
            : items === null ? <p className="sync-note" role="status">Reading…</p>
            : items.length === 0 ? <p className="sync-note">Nothing that I could keep.</p> : (
              <ul className="sync-took">
                {items.map((item) => (
                  <li key={itemKey(item)}>
                    <figure className="sync-quote">
                      <blockquote><bdi>{item.words}</bdi></blockquote>
                      <figcaption><span>{item.mine ? "You" : <bdi>{item.who.name}</bdi>}, <time dateTime={item.at} title={dateTime(item.at)}>{shortTime(item.at)}</time></span></figcaption>
                    </figure>
                    {!item.mine ? <p className="sync-note">Fine in a draft, never remembered</p>
                      : item.remembered ? <p className="sync-note">Remembered</p>
                      : !item.rememberable ? <p className="sync-note">Sync doesn't keep this.</p>
                      : choosing === itemKey(item) ? (
                        <div className="sync-row" role="group" aria-label="Who will see it?">
                          <span className="sync-note">Who will see it?</span>
                          <button type="button" className="sync-again" disabled={busy} autoFocus onClick={() => void remember(item, true)}>Everyone here</button>
                          <button type="button" className="sync-again" disabled={busy} onClick={() => void remember(item, false)}>Only me</button>
                          <button type="button" className="sync-flag" disabled={busy} onClick={() => setChoosing(null)}>Not now</button>
                        </div>
                      ) : <button type="button" className="sync-again" disabled={busy} onClick={() => { setChoosing(itemKey(item)); setNote(null); }}>Remember this</button>}
                  </li>
                ))}
              </ul>
            )}
          {note && <p className="sync-warn" role="alert">{note}</p>}
        </>
      )}
    </div>
  );
}
