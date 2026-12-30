/**
 * "What Sync remembers": the wishes a person confirmed about themselves, with what they may do about each, and what
 * others in this group had Sync remember. It needs no model, so it works with every switch off. The server holds the
 * wait behind "Undo": a page that closes leaves nothing behind.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { AssistantWish, AssistantWishDone } from "@sync-stellar/schemas";
import { assistant, onMemoryNews } from "../../lib/assistant.ts";
import { ApiFailure } from "../../lib/api.ts";
import { explain } from "../../lib/messages.ts";
import type { StreamState } from "../../lib/stream.ts";
import "../../styles/assistant.css";

/** As long as the page offers "Undo". The server erases a little later. */
export const UNDO_MS = 10_000;
/** The line after "Forget all". It promises no more than the notice does. */
export const FORGOTTEN_ALL = "Forgotten here. The outside AI service may keep copies for up to 30 days, longer if its safety check flagged them.";
const REFUSED: Readonly<Record<NonNullable<AssistantWishDone["reason"]>, string>> = {
  NOT_FOUND: "That one is gone.", CHANGED: "It was changed on another device. Save again to keep your words.", NOT_KEPT: "Sync doesn't keep this.",
  TOO_LONG: "Too long to keep.", TOO_MANY: "There is no room for another. Forget one first.", UNAVAILABLE: "Sync can't do this just now.",
};

type UnreadReason = NonNullable<AssistantWish["unreadableReason"]>;
const OWN_REASON: Record<UnreadReason, string> = {
  NOT_CONFIRMED: "Not given to the AI · Not confirmed yet.",
  EXPIRED: "Not given to the AI · Out of date.",
  NO_CONSENT: "Not given to the AI · You have no yes in this group.",
  BEFORE_CONSENT: "Not given to the AI · Confirmed before your current yes.",
  OWN_SWITCH_OFF: "Not given to the AI · Your own switch is off.",
  SOURCE_GONE: "Not given to the AI · The message it came from is gone.",
  HELD_BACK: "Sync doesn't use this one.",
};
const OTHER_REASON: Record<UnreadReason, string> = {
  NOT_CONFIRMED: "Not given to the AI · Not confirmed yet.",
  EXPIRED: "Not given to the AI · Out of date.",
  NO_CONSENT: "Not given to the AI · Their yes is not in force for it.",
  BEFORE_CONSENT: "Not given to the AI · Confirmed before their current yes.",
  OWN_SWITCH_OFF: "Not given to the AI · Their own switch is off.",
  SOURCE_GONE: "Not given to the AI · The message it came from is gone.",
  HELD_BACK: "Sync doesn't use this one.",
};

const day = (at: string): string => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const isOfflineError = (failure: unknown): boolean =>
  (typeof navigator !== "undefined" && navigator.onLine === false)
  || failure instanceof TypeError;

export interface MemoryProps {
  groupId: string;
  me: string;
  /** Null until read. */
  wishes: { mine: readonly AssistantWish[]; group: readonly AssistantWish[] } | null;
  failed: boolean;
  offline?: boolean;
  /** Ones just forgotten, which can still be taken back. */
  forgotten: readonly AssistantWish[];
  busy: boolean;
  note: string | null;
  now?: number;
  onRetry: () => void;
  /** Resolves true when the new words were taken. */
  onChange: (wish: AssistantWish, words: string) => Promise<boolean>;
  onKeep: (wish: AssistantWish) => void;
  onForget: (wish: AssistantWish) => void;
  onUndo: (wishId: string) => void;
  onForgetAll: () => void;
  onOpenConsent?: ((groupId: string) => void) | undefined;
  onTurnOnOwnSwitch?: (() => void) | undefined;
}

export function Memory({
  groupId, me, wishes, failed, offline = false, forgotten, busy, note, now = Date.now(),
  onRetry, onChange, onKeep, onForget, onUndo, onForgetAll, onOpenConsent, onTurnOnOwnSwitch,
}: MemoryProps) {
  const [sure, setSure] = useState(false);
  if (!wishes) {
    return failed
      ? <p className="sync-note">{offline ? "You're offline. Can't load this now." : "Can't load this now."}<button type="button" className="link" onClick={onRetry}>Try again</button></p>
      : <p className="sync-note" role="status">Reading…</p>;
  }
  const gone = new Set(forgotten.map((w) => w.id));
  const mine = [...wishes.mine.filter((w) => !gone.has(w.id)), ...forgotten].sort((a, b) => a.saidAt.localeCompare(b.saidAt) || a.id.localeCompare(b.id));
  const theirs = wishes.group.filter((w) => w.owner.id !== me && w.state === "CONFIRMED");
  const elsewhere = new Map(mine.flatMap((w) => (w.group && w.group.id !== groupId ? [[w.group.id, w.group.name] as const] : [])));
  const row = (wish: AssistantWish): ReactNode => gone.has(wish.id)
    ? <li key={wish.id}><span role="status">Forgotten.</span><button type="button" className="sync-again" disabled={busy} onClick={() => onUndo(wish.id)}>Undo</button></li>
    : <Wish key={wish.id} groupId={groupId} wish={wish} now={now} busy={busy} onChange={onChange} onKeep={onKeep} onForget={onForget} onOpenConsent={onOpenConsent} onTurnOnOwnSwitch={onTurnOnOwnSwitch} />;
  const section = (title: string, hint: string, rows: ReactNode[]): ReactNode => rows.length > 0 && (
    <section aria-label={title}>
      <h3><bdi>{title}</bdi>{hint && ` · ${hint}`}</h3>
      <ul className="sync-wishes">{rows}</ul>
    </section>
  );
  const here = mine.find((w) => w.group?.id === groupId)?.group?.name;
  return (
    <>
      {note && <p className="sync-note" role="status">{note}</p>}
      {mine.length === 0 && theirs.length === 0 && <p className="sync-note">Nothing yet.</p>}
      {section("Only you", "", mine.filter((w) => w.group === null).map(row))}
      {section(here ?? "This group", "the group sees these", mine.filter((w) => w.group?.id === groupId).map(row))}
      {section("Others in this group", "", theirs.map((w) => (
        <li key={w.id}>
          <span>
            <b><bdi>{w.owner.name}</bdi>: {w.words ?? "can't be read just now"}</b>
            <small>{day(w.saidAt)} · until {day(w.until)}</small>
            {!w.readable && <small className="sync-wish-note">{w.unreadableReason ? OTHER_REASON[w.unreadableReason] : "Not given to the AI."}</small>}
          </span>
        </li>
      )))}
      {[...elsewhere].map(([id, name]) => <div key={id}>{section(name, "that group sees these", mine.filter((w) => w.group?.id === id).map(row))}</div>)}
      {sure ? (
        <div className="sync-col" role="group" aria-label="Forget all?">
          <p className="sync-say">Forget all your wishes and talks with Sync? Your money and your chats stay.</p>
          <div className="sync-row">
            <button type="button" className="sync-again" disabled={busy} onClick={() => { setSure(false); onForgetAll(); }}>Forget all</button>
            <button type="button" className="sync-again" onClick={() => setSure(false)}>Keep</button>
          </div>
        </div>
      ) : <button type="button" className="sync-again" disabled={busy} onClick={() => setSure(true)}>Forget all</button>}
      <p className="sync-note">Only wishes you confirmed about yourself.</p>
    </>
  );
}

function Wish({ groupId, wish, now, busy, onChange, onKeep, onForget, onOpenConsent, onTurnOnOwnSwitch }: {
  groupId: string; wish: AssistantWish; now: number; busy: boolean;
} & Pick<MemoryProps, "onChange" | "onKeep" | "onForget" | "onOpenConsent" | "onTurnOnOwnSwitch">) {
  const [words, setWords] = useState<string | null>(null);
  const suggested = wish.state === "SUGGESTED";
  const ended = !suggested && (wish.unreadableReason === "EXPIRED" || Date.parse(wish.until) <= now);
  const named = wish.words ?? "Words that can't be read just now";
  const reason = wish.readable ? null : wish.unreadableReason;
  const whyLine = wish.readable
    ? null
    : reason
      ? OWN_REASON[reason]
      : "Not given to the AI.";
  const showYes = (suggested || ended) && reason !== "HELD_BACK" && reason !== "SOURCE_GONE";
  const showConfirmAgain = !showYes && reason === "BEFORE_CONSENT" && wish.words !== null;
  const showOpenConsent = reason === "NO_CONSENT" && wish.group?.id === groupId && !!onOpenConsent;
  const showTurnOn = reason === "OWN_SWITCH_OFF" && !!onTurnOnOwnSwitch;
  if (words !== null) {
    return (
      <li>
        <form onSubmit={(e) => { e.preventDefault(); if (words.trim()) void onChange(wish, words).then((taken) => { if (taken) setWords(null); }); }}>
          <label className="sr-only" htmlFor={`wish-${wish.id}`}>Your wish</label>
          <textarea id={`wish-${wish.id}`} value={words} maxLength={280} autoFocus onChange={(e) => setWords(e.target.value)} />
          <div className="sync-row">
            <button type="submit" className="sync-again" disabled={busy || !words.trim()}>Save</button>
            <button type="button" className="sync-again" onClick={() => setWords(null)}>Cancel</button>
          </div>
        </form>
      </li>
    );
  }
  return (
    <li>
      <span>
        {suggested && <small>Remember this? {wish.group ? "Everyone here will see it." : "Only you will see it."}</small>}
        {ended && <small>Still true?</small>}
        <b dir="auto">{wish.words === null ? named : `“${wish.words}”`}</b>
        {!suggested && <small>{day(wish.saidAt)} · until {day(wish.until)}</small>}
        {whyLine && !suggested && <small className="sync-wish-note">{whyLine}</small>}
      </span>
      <div className="sync-row">
        {showYes && <button type="button" className="sync-again" aria-label={`Yes: ${named}`} disabled={busy} onClick={() => onKeep(wish)}>Yes</button>}
        {showConfirmAgain && <button type="button" className="sync-again" aria-label={`Confirm again: ${named}`} disabled={busy} onClick={() => onKeep(wish)}>Confirm again</button>}
        {showOpenConsent && <button type="button" className="sync-again" aria-label={`Read the notice: ${named}`} disabled={busy} onClick={() => onOpenConsent(wish.group!.id)}>Read the notice</button>}
        {showTurnOn && <button type="button" className="sync-again" aria-label={`Turn on my switch: ${named}`} disabled={busy} onClick={onTurnOnOwnSwitch}>Turn on my switch</button>}
        {!suggested && wish.words !== null && <button type="button" className="sync-again" aria-label={`Change: ${named}`} onClick={() => setWords(wish.words)}>Change</button>}
        <button type="button" className="sync-again" aria-label={`${suggested ? "No" : "Forget"}: ${named}`} disabled={busy} onClick={() => onForget(wish)}>{suggested ? "No" : "Forget"}</button>
      </div>
    </li>
  );
}

export interface MemoryView {
  /** How many of one's own wishes Sync remembers, once read. */
  count: number | null;
  panel: ReactNode;
}

export function useMemory({ groupId, me, open, stream, onErased, onOpenConsent, onTurnOnOwnSwitch }: {
  groupId: string; me: string;
  /** Read only while its sheet is open. */
  open: boolean; stream: StreamState;
  /** Talks were erased too, so the chat reads its turns again. */
  onErased: () => void;
  onOpenConsent?: ((groupId: string) => void) | undefined;
  onTurnOnOwnSwitch?: (() => void) | undefined;
}): MemoryView {
  const [wishes, setWishes] = useState<MemoryProps["wishes"]>(null);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const [round, setRound] = useState(0);
  const [forgotten, setForgotten] = useState<AssistantWish[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const keys = useRef(new Map<string, string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const again = useCallback(() => setRound((n) => n + 1), []);

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    setFailed(false);
    setOffline(false);
    Promise.all([assistant.myWishes(abort.signal), assistant.groupWishes(groupId, abort.signal)]).then(
      ([mine, group]) => { if (!abort.signal.aborted) setWishes({ mine: mine.wishes, group: group.wishes }); },
      (failure) => { if (!abort.signal.aborted) { setFailed(true); setOffline(isOfflineError(failure)); } });
    return () => abort.abort();
  }, [open, groupId, round, stream]);
  useEffect(() => (open ? onMemoryNews(again) : undefined), [open, again]);
  useEffect(() => () => { for (const timer of timers.current.values()) clearTimeout(timer); }, []);
  // Closed, it keeps nothing: what was forgotten is gone and a note is old.
  useEffect(() => { if (!open) { setForgotten([]); setNote(null); } }, [open]);

  /** One change at a time. Asked again after a lost answer, it has the same key. */
  const change = async (request: string, work: (key: string) => Promise<{ ok: boolean; reason: string | null }>): Promise<boolean> => {
    setBusy(true);
    setNote(null);
    let key = keys.current.get(request);
    if (!key) keys.current.set(request, (key = crypto.randomUUID()));
    try {
      const reply = await work(key);
      keys.current.delete(request);
      if (!reply.ok) setNote(REFUSED[reply.reason as keyof typeof REFUSED] ?? "Sync can't do this just now.");
      return reply.ok;
    } catch (failure) {
      setNote(explain(failure instanceof ApiFailure ? failure.code : "CLIENT"));
      return false;
    } finally {
      setBusy(false);
      again();
    }
  };
  const drop = (wishId: string): void => {
    clearTimeout(timers.current.get(wishId));
    timers.current.delete(wishId);
    setForgotten((list) => list.filter((w) => w.id !== wishId));
  };

  const panel = (
    <Memory groupId={groupId} me={me} wishes={wishes} failed={failed} offline={offline} forgotten={forgotten} busy={busy} note={note}
      onOpenConsent={onOpenConsent}
      onTurnOnOwnSwitch={onTurnOnOwnSwitch}
      onRetry={() => { setWishes(null); again(); }}
      onChange={async (wish, words) => {
        const taken = await change(`change:${wish.id}:${wish.revision}:${words}`, (key) => assistant.changeWish(wish.id, wish.revision, words, key));
        if (taken) setNote("Changed.");
        return taken;
      }}
      onKeep={(wish) => void change(`keep:${wish.id}`, (key) => assistant.keepWish(wish.id, key))}
      onForget={(wish) => void change(`forget:${wish.id}`, (key) => assistant.forgetWish(wish.id, key)).then((done) => {
        if (!done) return;
        setForgotten((list) => [...list, wish]);
        timers.current.set(wish.id, setTimeout(() => drop(wish.id), UNDO_MS));
      })}
      onUndo={(wishId) => void change(`undo:${wishId}`, (key) => assistant.undoForget(wishId, key)).then((done) => { if (done) drop(wishId); })}
      onForgetAll={() => void change("forget-all", assistant.forgetEverything).then((done) => {
        if (!done) return;
        for (const wishId of [...timers.current.keys()]) drop(wishId);
        setNote(FORGOTTEN_ALL);
        onErased();
      })} />
  );
  return { count: wishes ? wishes.mine.filter((w) => w.state === "CONFIRMED" && !forgotten.some((gone) => gone.id === w.id)).length : null, panel };
}
