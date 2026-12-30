/**
 * Sync in one group's chat. With the AI off there is nothing here: no request, no mark, and the chat is what it was.
 * The group's words and the private words are held in two places that never meet; a private question is sent by one
 * call, which cannot post a message.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { z } from "zod";
import type { AssistantTurn, assistantStatusSchema, ChatEvent } from "@sync-stellar/schemas";
import { assistant, isDistress, mentionsSync, onAssistantNews, type CatchUpWindow } from "../../lib/assistant.ts";
import { ApiFailure } from "../../lib/api.ts";
import { messageText } from "../../lib/events.ts";
import { isErased } from "../../lib/leaving.ts";
import { explain } from "../../lib/messages.ts";
import type { StreamState } from "../../lib/stream.ts";
import type { Names } from "../../types.ts";
import type { Caret } from "../../ui/Conversation.tsx";
import { ViewBoundary } from "../../ui/ViewBoundary.tsx";
import { GroupComposer, PrivateComposer } from "./Composers.tsx";
import { WhoSees } from "../who-sees/WhoSees.tsx";
import { useMemory } from "./Memory.tsx";
import { Lock, Pearl } from "./Pearl.tsx";
import { Settings, type StatusState } from "./Settings.tsx";
import type { AssistantNotice } from "./types.ts";
import { isOpen, Turn } from "./Turn.tsx";
import { YesCard, type YesKind } from "./YesCard.tsx";
import "../../styles/assistant.css";

type Status = z.infer<typeof assistantStatusSchema>;
type YesPurpose = "group" | "own-on" | "private";
const POLL_MS = 4000;
/**
 * How long the yes card and the note wait after a message is posted. The app's own answer to it is made a moment later,
 * and comes first; to somebody in distress nothing else is shown at all.
 */
export const HOLD_MS = 2000;
/** A message with a call for Sync that was not answered by the group's Sync: `id` once the server has it. */
interface Sent { n: number; text: string; id: string | null; due: boolean }
const QUICK = [["My share", "What is my share?"], ["What did we agree?", "What did we agree?"]] as const;
const WINDOWS: readonly (readonly [CatchUpWindow, string])[] = [["SINCE_YESTERDAY", "Since yesterday"], ["LAST_WEEK", "Last week"], ["LAST_200", "Last 200 messages"]];
const words = (failure: unknown): string => explain(failure instanceof ApiFailure ? failure.code : "CLIENT");
const isOfflineError = (failure: unknown): boolean =>
  (typeof navigator !== "undefined" && navigator.onLine === false)
  || failure instanceof TypeError;
const OWN_OFF_MESSAGE = "Your yes is kept, but nothing you write is read because your own switch is off.";

export interface SyncView {
  /** Only the asker's private chat with Sync is shown. */
  onlyMe: boolean;
  /** What belongs under one of the group's messages. */
  after: (event: ChatEvent) => ReactNode;
  /** Whether the group's messages carry their ids, so that a source can be found. */
  ready: boolean;
  /** Changes when something of Sync's is added under the messages, so that the chat can keep up. */
  grown: string;
  /** After the group's newest message. */
  tail: ReactNode;
  /** The private chat, shown in place of the group's messages. */
  privateChat: ReactNode;
  composer: ReactNode;
}

export function useSync({ enabled, groupId, events, names, me, stream, lead, send, list, draft: groupDraft, setDraft: setGroupDraft, caret }: {
  enabled: boolean; groupId: string; events: readonly ChatEvent[]; names: Names; me: string; stream: StreamState; lead?: ReactNode;
  /** Posts to the group, the way the chat always has, and tells the message's id. */
  send: (text: string, posted: (messageId: string) => void) => void;
  /** The group box's words, which the chat keeps. */
  draft: string;
  setDraft: (value: string) => void;
  caret: { current: Caret | null };
  list: { readonly current: HTMLElement | null };
}): SyncView | null {
  const [status, setStatus] = useState<Status | null>(null);
  const [statusState, setStatusState] = useState<StatusState>("loading");
  const [keepKnownOnAlert, setKeepKnownOnAlert] = useState(false);
  const [noticeChange, setNoticeChange] = useState<{ version: number; previousLines: readonly string[] } | null>(null);
  const [ownNoticeChange, setOwnNoticeChange] = useState<{ version: number; previousLines: readonly string[] } | null>(null);
  const [ownSwitchOffNote, setOwnSwitchOffNote] = useState(false);
  const [yesPurpose, setYesPurpose] = useState<YesPurpose>("group");
  const [groupTurns, setGroupTurns] = useState<AssistantTurn[]>([]);
  const [privateTurns, setPrivateTurns] = useState<AssistantTurn[]>([]);
  const [groupTurnsError, setGroupTurnsError] = useState<string | null>(null);
  const [privateTurnsError, setPrivateTurnsError] = useState<string | null>(null);
  const [onlyMe, setOnlyMe] = useState(false);
  const [privateDraft, setPrivateDraft] = useState("");
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [privateError, setPrivateError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [settings, setSettings] = useState(false);
  const [rememberedOpen, setRememberedOpen] = useState(false);
  const [yesError, setYesError] = useState<string | null>(null);
  /** The group question waiting for a yes, and one that was not sent to Sync, with why. */
  const [waiting, setWaiting] = useState<Sent | null>(null);
  const [kept, setKept] = useState<(Sent & { why: string; change: "yes" | "switch" | "own-on" | null }) | null>(null);
  const sentCount = useRef(0);
  const [windows, setWindows] = useState(false);
  const keys = useRef(new Map<string, string>());
  const byKeys = useRef(false);
  const lastNotice = useRef<AssistantNotice | null>(null);
  const lastOwnNotice = useRef<AssistantNotice | null>(null);

  const keyFor = (request: string): string => {
    let key = keys.current.get(request);
    if (!key) keys.current.set(request, (key = crypto.randomUUID()));
    return key;
  };
  const again = useCallback(() => setRound((n) => n + 1), []);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const goOffline = () => setStatusState((prev) => (prev === "ok" ? "offline" : prev));
    const goOnline = () => again();
    window.addEventListener("offline", goOffline);
    window.addEventListener("online", goOnline);
    return () => {
      window.removeEventListener("offline", goOffline);
      window.removeEventListener("online", goOnline);
    };
  }, [enabled, again]);

  /* Read the switches. If the very first read fails, the page stays as it was without Sync. */
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    assistant.groupStatus(groupId, abort.signal).then((value) => {
      if (abort.signal.aborted) return;
      const previous = lastNotice.current;
      if (previous && previous.version !== value.notice.version) {
        setNoticeChange({ version: value.notice.version, previousLines: previous.lines });
        setYesError(null);
        setError(null);
      } else if (value.group?.consented) {
        setNoticeChange(null);
      }
      const previousOwn = lastOwnNotice.current;
      if (previousOwn && previousOwn.version !== value.ownNotice.version) {
        setOwnNoticeChange({ version: value.ownNotice.version, previousLines: previousOwn.lines });
        setYesError(null);
        setError(null);
      }
      lastNotice.current = value.notice;
      lastOwnNotice.current = value.ownNotice;
      setStatus(value);
      setStatusState("ok");
      setKeepKnownOnAlert(false);
    }, (failure) => {
      if (abort.signal.aborted) return;
      if (lastNotice.current !== null || (failure instanceof ApiFailure && failure.code === "RATE_LIMITED")) {
        setStatusState(isOfflineError(failure) ? "offline" : "error");
        if (lastNotice.current === null && failure instanceof ApiFailure && failure.code === "RATE_LIMITED") {
          setError(words(failure));
        }
      }
    });
    return () => abort.abort();
  }, [enabled, groupId, round, stream]);

  useEffect(() => (enabled ? onAssistantNews((news) => { if (news.groupId === groupId || news.groupId === null) again(); }) : undefined),
    [enabled, groupId, again]);

  // A message with an answer under it stays asked about after its words are erased.
  const held = groupTurns.map((t) => t.questionEvent).join();
  const asked = useMemo(() => {
    const answeredUnder = new Set(held.split(","));
    return enabled ? events.filter((e) => answeredUnder.has(e.id) || mentionsSync(messageText(e) ?? "")).slice(-50).map((e) => e.id) : [];
  }, [enabled, events, held]);
  const askedKey = asked.join(",");
  // The server refuses an answer that rests on an erased message, but sends no news of it: read again.
  const erasedKey = useMemo(() => (enabled ? events.filter(isErased).map((e) => e.id).join() : ""), [enabled, events]);
  useEffect(() => {
    if (!enabled || !askedKey) return;
    const abort = new AbortController();
    assistant.groupTurns(groupId, askedKey.split(","), abort.signal).then(
      (value) => { if (!abort.signal.aborted) { setGroupTurns(value.turns); setGroupTurnsError(null); } },
      (failure) => { if (!abort.signal.aborted && failure instanceof ApiFailure && failure.code === "RATE_LIMITED") setGroupTurnsError(words(failure)); },
    );
    return () => abort.abort();
  }, [enabled, groupId, askedKey, erasedKey, round, stream]);

  // Only once the switches have been read: where that fails, the page asks nothing more.
  const read = enabled && status !== null;
  // The asker's own: the private chat, and under their own messages what the app answered to them alone.
  useEffect(() => {
    if (!read) return;
    const abort = new AbortController();
    assistant.privateTurns(groupId, abort.signal).then(
      (value) => { if (!abort.signal.aborted) { setPrivateTurns(value.turns); setPrivateTurnsError(null); } },
      (failure) => { if (!abort.signal.aborted && failure instanceof ApiFailure && failure.code === "RATE_LIMITED") setPrivateTurnsError(words(failure)); },
    );
    return () => abort.abort();
  }, [read, groupId, askedKey, erasedKey, onlyMe, round, stream]);

  // The stream says when; this is for a line it missed.
  const open = [...groupTurns, ...privateTurns].some(isOpen);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(again, POLL_MS);
    return () => clearInterval(timer);
  }, [open, again]);

  /** One change at a time. Asked again after a lost answer, it has the same key. */
  const changeWith = async (request: string, work: (key: string) => Promise<{ ok: boolean; reason: string | null; sentence: string | null }>): Promise<{ error: string | null; reason: string | null }> => {
    setBusy(true);
    try {
      const reply = await work(keyFor(request));
      keys.current.delete(request);
      again();
      return reply.ok ? { error: null, reason: null } : { error: reply.sentence ?? "Sync did not take this. Ask again.", reason: reply.reason };
    } catch (failure) {
      return { error: words(failure), reason: null };
    } finally {
      setBusy(false);
    }
  };
  const change = async (request: string, work: (key: string) => Promise<{ ok: boolean; reason: string | null; sentence: string | null }>): Promise<string | null> =>
    (await changeWith(request, work)).error;

  const privateList = useRef<HTMLOListElement>(null);
  const memory = useMemory({
    groupId,
    me,
    open: enabled && settings,
    stream,
    onErased: again,
    onOpenConsent: () => {
      setRememberedOpen(false);
      setYesPurpose("group");
      setYesError(null);
      setAsking(true);
      again();
    },
    onTurnOnOwnSwitch: () => {
      setRememberedOpen(false);
      setYesPurpose("own-on");
      setYesError(null);
      setAsking(true);
      again();
    },
  });
  const grown = [...groupTurns, ...privateTurns].map((t) => t.state).join() + (waiting?.due ? waiting.text : "") + (kept?.due ? kept.why : "");
  // The private chat keeps to its newest, as the group's does.
  useEffect(() => {
    if (onlyMe && privateList.current) privateList.current.scrollTop = privateList.current.scrollHeight;
  }, [onlyMe, grown, asking]);

  if (!enabled) return null;
  // Until the switches are read, the box is the group's plain one, in the place it will keep, so that no typed word is lost.
  if (!status) {
    return {
      onlyMe: false, ready: false, grown: "", after: () => null,
      tail: error ? (
        <li className="sync-note-row">
          <p className="sync-warn" role="alert">{error} <button type="button" className="link" onClick={again}>Try again</button></p>
        </li>
      ) : null,
      privateChat: null,
      composer: (
        <>
          <div className="sync-pane">
            <GroupComposer value={groupDraft} onChange={setGroupDraft} onSend={(text) => send(text, () => {})} lead={lead} caret={caret} />
          </div>
        </>
      ),
    };
  }

  const group = status.group;
  const ownSwitch = status.me.switch;
  const groupConsented = !!group?.consented && ownSwitch !== "OFF";
  const off = !status.available ? status.sentence : !group?.allowed ? "Sync's AI is not open to this group yet." : !group.on ? "Sync is off in this group." : null;
  const localGroupChanged = noticeChange !== null && noticeChange.version === status.notice.version;
  const serverOlder = !!group?.consentedOlder && !group.consented;
  const noticeChanged = serverOlder || localGroupChanged;
  const newLines = localGroupChanged
    ? status.notice.lines.filter((line) => !noticeChange.previousLines.includes(line))
    : serverOlder ? group.newLines : [];
  const ownNoticeChanged = ownNoticeChange !== null && ownNoticeChange.version === status.ownNotice.version;
  const ownNewLines = ownNoticeChanged
    ? status.ownNotice.lines.filter((line) => !ownNoticeChange.previousLines.includes(line))
    : [];

  const own = [...privateTurns].reverse();
  /** The app's own answers to a message of the reader's, seen by nobody else. */
  const answered = (messageId: string): AssistantTurn[] => own.filter((t) => t.questionEvent === messageId);
  /** Whether the card or the note for this message may be shown now. */
  const shows = (sent: Sent | null): boolean => !!sent?.id && !answered(sent.id).some(isDistress) && (sent.due || answered(sent.id).length > 0);

  async function turnOnOwnSwitch(fromKeys = false): Promise<void> {
    setError(null);
    const result = await changeWith(`me:${status!.ownNotice.version}`, (key) => assistant.setMe(true, status!.ownNotice.version, key));
    if (result.reason === "NOT_TAKEN") {
      // Never re-send automatically: open the card so the person reads the fresh notice text.
      setOwnSwitchOffNote(false);
      setYesPurpose("own-on");
      setYesError(null);
      setAsking(true);
      setKept((now) => (now?.change === "own-on" ? null : now));
      return;
    }
    if (result.error) {
      setKeepKnownOnAlert(true);
      setError(`Couldn't turn it on. Your own switch is still ${ownSwitch === "OFF" ? "off" : "not set"}.`);
      return;
    }
    setOwnNoticeChange(null);
    setOwnSwitchOffNote(false);
    setKept((now) => (now?.change === "own-on" ? null : now));
    if (fromKeys) setTimeout(() => document.getElementById(onlyMe ? "private-draft" : "draft")?.focus(), 0);
  }

  /** Whether the card that asked has gone. */
  async function sayYes(messageId: string | null): Promise<boolean> {
    setError(null);

    // One press does one thing, the thing it names:
    // own switch / private purpose -> only the own switch, using ownNotice.version (never gives any group a yes).
    if (yesPurpose === "own-on" || yesPurpose === "private") {
      const ownVersion = status!.ownNotice.version;
      const meResult = await changeWith(`me:${ownVersion}`, (key) => assistant.setMe(true, ownVersion, key));
      if (meResult.reason === "NOT_TAKEN") {
        // Re-read already triggered by changeWith; keep card open and never resend automatically.
        setYesError(meResult.error);
        return false;
      }
      if (meResult.error) { setYesError(meResult.error); return false; }
      setOwnNoticeChange(null);
      setOwnSwitchOffNote(false);
      setYesError(null);
      setAsking(false);
      return true;
    }

    // Group purpose -> only the group consent, using notice.version, whatever the own switch is (UNSET, ON, OFF).
    const version = status!.notice.version;
    const result = await changeWith(`consent:${version}:${messageId}`, (key) => assistant.consent(groupId, version, messageId, key));
    if (result.reason === "OWN_SWITCH_OFF") {
      setOwnSwitchOffNote(true);
      setNoticeChange(null);
      setYesError(null);
      setAsking(false);
      setKept(waiting ? { ...waiting, why: OWN_OFF_MESSAGE, change: "own-on" } : null);
      setWaiting(null);
      return true;
    }
    if (result.reason === "NOT_TAKEN") {
      // Re-read already triggered by changeWith; keep card open and never resend automatically.
      setYesError(result.error);
      return false;
    }
    if (result.error) { setYesError(result.error); return false; }
    setNoticeChange(null);
    setYesError(null);
    setAsking(false);
    setWaiting(null);
    setKept(null);
    return true;
  }
  const sayNo = (): void => {
    if (waiting !== null) setKept({ ...waiting, why: "Not sent to Sync's AI. You said no here.", change: "yes" });
    setWaiting(null);
    setAsking(false);
    setYesError(null);
  };

  /** The server has the message. Read what it answered by itself, and only then show what asks or says no. */
  const posted = (n: number, messageId: string): void => {
    const set = (patch: Partial<Sent>): void => {
      setWaiting((now) => (now?.n === n ? { ...now, ...patch } : now));
      setKept((now) => (now?.n === n ? { ...now, ...patch } : now));
    };
    set({ id: messageId });
    setTimeout(() => {
      assistant.privateTurns(groupId).then((value) => setPrivateTurns(value.turns), () => {}).finally(() => { set({ due: true }); again(); });
    }, HOLD_MS);
  };

  const sendToGroup = (text: string): void => {
    if (!mentionsSync(text)) return send(text, () => {});
    const n = ++sentCount.current;
    const sent: Sent = { n, text, id: null, due: false };
    if (off !== null) {
      setKept({ ...sent, why: off, change: group?.allowed && !group.on && status.available ? "switch" : null });
      setWaiting(null);
    } else if (group?.consented && ownSwitch === "OFF") {
      setKept({ ...sent, why: OWN_OFF_MESSAGE, change: "own-on" });
      setWaiting(null);
    } else if (!groupConsented) {
      setKept(null);
      setWaiting(sent);
      setYesPurpose("group");
      setYesError(null);
    } else {
      setKept(null);
      setWaiting(null);
    }
    send(text, (messageId) => posted(n, messageId));
    again();
  };

  const goPrivate = (carried: string): void => {
    if (carried) setPrivateDraft((draft) => (draft ? `${draft} ${carried}` : carried));
    setPrivateError(null);
    setOnlyMe(true);
    // Once it is shown: the box that was written in is hidden now.
    setTimeout(() => document.getElementById("private-draft")?.focus(), 0);
    again();
  };

  /** The only ways a private question leaves the page. */
  async function ask(request: string, work: (key: string) => Promise<{ turn: unknown; sentence: string | null }>, done: () => void): Promise<void> {
    setBusy(true);
    setPrivateError(null);
    try {
      const reply = await work(keyFor(request));
      keys.current.delete(request);
      if (reply.turn) { done(); again(); } else setPrivateError(reply.sentence ?? "Sync did not take this. Ask again.");
    } catch (failure) {
      setPrivateError(words(failure));
    } finally {
      setBusy(false);
    }
  }
  const askPrivately = (question: string): void => void ask(`ask:${question}`, (key) => assistant.askPrivately(groupId, question, key),
    () => setPrivateDraft((draft) => (draft === question ? "" : draft)));
  const catchUp = (window: CatchUpWindow): void => void ask(`catch:${window}`, (key) => assistant.catchUp(groupId, window, key), () => setWindows(false));

  const stop = (turnId: string): void => void change(`stop:${turnId}`, (key) => assistant.stop(turnId, key)).then(setError);
  const wrong = (turnId: string): void => void change(`wrong:${turnId}`, (key) => assistant.wrong(turnId, key)).then(setError);

  const showMessage = (messageId: string): void => {
    setOnlyMe(false);
    setError(null);
    // After the group's messages are shown again.
    setTimeout(() => {
      const row = Array.from(list.current?.querySelectorAll<HTMLElement>("[data-event]") ?? [])
        .find((el) => el.getAttribute("data-event") === messageId);
      if (!row) return setError("That message can't be opened here. It may be erased or not on this screen.");
      row.tabIndex = -1;
      row.scrollIntoView?.({ block: "center" });
      row.focus({ preventScroll: true });
    }, 0);
  };

  const forget = (turnId: string): void => void change(`forget:${turnId}`, (key) => assistant.forgetTurn(turnId, key)).then((refused) => {
    setError(refused);
    if (!refused) setPrivateTurns((turns) => turns.filter((t) => t.id !== turnId));
  });

  const newest = [...groupTurns, ...privateTurns].filter((t) => t.state === "DONE").reduce<AssistantTurn | null>((last, t) => (last === null || t.createdAt > last.createdAt ? t : last), null);
  const turnRow = (turn: AssistantTurn, onAgain?: (turn: AssistantTurn) => void): ReactNode => (
    <ViewBoundary key={turn.id} at={turn.id}>
      <Turn turn={turn} groupId={groupId} me={me} names={names} busy={busy} newest={turn.id === newest?.id} onStop={stop} onWrong={wrong} onForget={forget} onShowMessage={showMessage} onAgain={off === null ? onAgain : undefined} />
    </ViewBoundary>
  );

  const yesKind: YesKind = yesPurpose === "group" ? "group" : "own";
  const activeNotice = yesKind === "own" ? status.ownNotice : status.notice;
  const activeChanged = yesKind === "own" ? ownNoticeChanged : noticeChanged;
  const activeNewLines = yesKind === "own" ? ownNewLines : newLines;
  /** An answered card goes, and the keyboard with it. Not after a tap: that would raise a phone's keyboard. */
  const backToBox = (): void => {
    const keysUsed = byKeys.current;
    byKeys.current = false;
    if (keysUsed) document.getElementById(onlyMe ? "private-draft" : "draft")?.focus();
  };
  const card = (messageId: string | null): ReactNode => (
    <li className="sync-turn" onClickCapture={(e) => { byKeys.current = e.detail === 0; }}>
      <Pearl />
      <YesCard
        kind={yesKind}
        lines={activeNotice.lines}
        loading={statusState === "loading" && activeNotice.lines.length === 0}
        changed={activeChanged}
        newLines={activeNewLines}
        busy={busy}
        error={yesError}
        onYes={() => void sayYes(messageId).then((gone) => { if (gone) backToBox(); })}
        onNo={() => { sayNo(); backToBox(); }}
      />
    </li>
  );

  const after = (event: ChatEvent): ReactNode => {
    const text = messageText(event);
    const mine = event.actor === me && text !== null;
    const turns = [...groupTurns.filter((t) => t.questionEvent === event.id), ...(mine ? answered(event.id) : [])];
    return turns.map((turn) => turnRow(turn, turn.asker === me && text !== null ? () => { setOnlyMe(false); setGroupDraft(text); } : undefined));
  };

  const tail = (
    <>
      {waiting && shows(waiting) && card(waiting.id)}
      {kept && shows(kept) && (
        <li className="sync-note-row">
          <Pearl dim />
          <p className="sync-note">{kept.why}
            {kept.change === "yes" && <button type="button" className="link" onClick={() => { setYesPurpose("group"); setWaiting(kept); setKept(null); }}>Change</button>}
            {kept.change === "own-on" && <button type="button" className="link" disabled={busy} onClick={(e) => void turnOnOwnSwitch(e.detail === 0)}>Turn on my switch</button>}
            {kept.change === "switch" && <button type="button" className="link" disabled={busy}
              onClick={(e) => {
                const fromKeys = e.detail === 0;
                void change("group:true", (key) => assistant.setGroup(groupId, true, key)).then((refused) => {
                  setError(refused);
                  if (!refused) {
                    setKept(null);
                    if (fromKeys) setTimeout(() => document.getElementById("draft")?.focus(), 0);
                  }
                });
              }}>Switch on</button>}
          </p>
        </li>
      )}
      {groupTurnsError && !onlyMe && !settings && (
        <li className="sync-note-row">
          <p className="sync-warn" role="alert">{groupTurnsError} <button type="button" className="link" onClick={again}>Try again</button></p>
        </li>
      )}
      {error && !onlyMe && !settings && <li className="sync-note-row"><p className="sync-warn" role="alert">{error}</p></li>}
    </>
  );

  // Somebody in distress was the last to be answered: nothing beside it asks, offers or explains.
  const calm = !(own.length > 0 && isDistress(own[own.length - 1]!));
  const privateChat = (
    <>
      <div className="sync-bar">
        <Lock size={18} />
        <p><b>Only to you</b><small>The group doesn’t see that you asked.</small></p>
        <WhoSees compact about={{ kind: "ask", groupId, me, only: true }} />
        <button type="button" onClick={(e) => {
          setOnlyMe(false);
          if (e.detail === 0) setTimeout(() => document.getElementById("draft")?.focus(), 0);
        }}>Back to group</button>
      </div>
      <div className="chat-log sync-log" role="log" aria-label="Your private chat with Sync">
      <ol ref={privateList} className="messages sync-private" tabIndex={0}>
        {own.length === 0 && <li className="empty">Ask Sync something only you will see.</li>}
        {own.map((turn) => (
          <PrivatePair key={turn.id} question={turn.kind === "CATCH_UP" ? "Catch me up" : turn.question}>
            {turnRow(turn, turn.kind === "CATCH_UP" ? () => setWindows(true) : turn.question !== null ? () => askPrivately(turn.question!) : undefined)}
          </PrivatePair>
        ))}
        {calm && statusState === "offline" && <li className="sync-note-row"><Pearl dim /><p className="sync-note">You're offline. Private questions can't be sent right now.</p></li>}
        {calm && ownSwitch === "OFF" && (asking ? card(null) : (
          <li className="sync-note-row"><Pearl dim /><p className="sync-note">Your own switch for Sync is off, so nothing you write is read.
            {group?.consented
              ? <button type="button" className="link" disabled={busy} onClick={(e) => void turnOnOwnSwitch(e.detail === 0)}>Turn on my switch</button>
              : <button type="button" className="link" onClick={() => { setYesPurpose("private"); setYesError(null); setAsking(true); }}>Read the notice</button>}</p></li>
        ))}
        {calm && ownSwitch === "UNSET" && group?.allowed && (asking ? card(null) : (
          <li className="sync-note-row"><Pearl dim /><p className="sync-note">Private questions need your own switch on.
            <button type="button" className="link" onClick={() => { setYesPurpose("private"); setYesError(null); setAsking(true); }}>Read the notice</button></p></li>
        ))}
        {calm && ownSwitch === "ON" && !group?.consented && group?.allowed && (asking ? card(null) : (
          <li className="sync-note-row"><Pearl dim /><p className="sync-note">Private questions about this group need your yes here.
            <button type="button" className="link" onClick={() => { setYesPurpose("group"); setYesError(null); setAsking(true); }}>Read the notice</button></p></li>
        ))}
        {calm && off !== null && <li className="sync-note-row"><Pearl dim /><p className="sync-note">{off}</p></li>}
        {privateTurnsError && (
          <li className="sync-note-row">
            <p className="sync-warn" role="alert">{privateTurnsError} <button type="button" className="link" onClick={again}>Try again</button></p>
          </li>
        )}
        {error && <li className="sync-note-row"><p className="sync-warn" role="alert">{error}</p></li>}
      </ol>
      </div>
      {calm && <div className="sync-quick">
        {windows ? (
          <>
            {WINDOWS.map(([window, label]) => <button key={window} type="button" disabled={busy || off !== null} onClick={() => catchUp(window)}>{label}</button>)}
            <button type="button" onClick={() => setWindows(false)}>Not now</button>
          </>
        ) : (
          <>
            <button type="button" disabled={busy || off !== null} onClick={() => setWindows(true)}>Catch me up</button>
            {QUICK.map(([label, question]) => <button key={label} type="button" disabled={busy || off !== null} onClick={() => askPrivately(question)}>{label}</button>)}
          </>
        )}
      </div>}
    </>
  );

  // Unknown is never shown as on or off, unless a turn-off write just failed and we know the real previous state.
  const known = statusState === "ok" || keepKnownOnAlert;
  const composer = (
    <>
      {/* Both boxes stay, one of them hidden, so that each keeps its own words and nothing moves between them. */}
      <div className="sync-pane" hidden={onlyMe}>
        <GroupComposer value={groupDraft} onChange={setGroupDraft} onSend={sendToGroup} onOnlyMe={goPrivate} lead={lead} off={off} caret={caret}
          seeing={<WhoSees compact about={{ kind: "ask", groupId, me, only: false }} />}
          onSettings={() => { setSettings(true); setRememberedOpen(false); setAsking(false); again(); }}
          warning={privateDraft.trim() ? (
            <p className="sync-hint"><span>Your private words were not posted.</span><button type="button" onClick={() => goPrivate("")}>Go back</button></p>
          ) : undefined} />
      </div>
      <div className="sync-pane" hidden={!onlyMe}>
        <PrivateComposer value={privateDraft} onChange={(value) => { setPrivateDraft(value); setPrivateError(null); }} onAsk={askPrivately} busy={busy} error={privateError} />
      </div>
      {settings && (
        <Settings
          ownSwitch={known ? ownSwitch : "UNKNOWN"}
          consented={known ? (group?.consented ?? false) : null}
          groupOn={known ? (group?.on ?? false) : null}
          allowed={known ? (group?.allowed ?? false) : null}
          statusState={statusState}
          noticeChanged={noticeChanged}
          newLines={newLines}
          ownNoticeChanged={ownNoticeChanged}
          ownNewLines={ownNewLines}
          ownSwitchOffNote={ownSwitchOffNote}
          notice={status.notice}
          ownNotice={status.ownNotice}
          busy={busy}
          error={asking ? yesError : error}
          asking={asking}
          yesKind={yesKind}
          memory={memory}
          rememberedOpen={rememberedOpen}
          onRememberedChange={setRememberedOpen}
          onClose={() => { setSettings(false); setRememberedOpen(false); setAsking(false); setError(null); setKeepKnownOnAlert(false); }}
          onRetryStatus={again}
          onOwnSwitch={(on) => {
            setError(null);
            if (on) {
              setYesPurpose("own-on");
              setYesError(null);
              setAsking(true);
            } else {
              void change("me:false", (key) => assistant.setMe(false, undefined, key)).then((refused) => {
                if (refused) {
                  setKeepKnownOnAlert(true);
                  setError(`Couldn't turn it off. ${ownSwitch === "ON" ? "Your switch is still on." : "It is still not set."}`);
                } else {
                  setOwnSwitchOffNote(false);
                  setKeepKnownOnAlert(false);
                }
              });
            }
          }}
          onTurnOnOwnSwitch={() => void turnOnOwnSwitch()}
          onRead={(read) => {
            setError(null);
            if (read) {
              setYesPurpose("group");
              setYesError(null);
              setAsking(true);
            } else {
              void change("withdraw", (key) => assistant.withdraw(groupId, key)).then((refused) => {
                if (refused) {
                  setKeepKnownOnAlert(true);
                  setError(group?.consented ? "Couldn't take your yes back. It is still on." : refused);
                } else {
                  setOwnSwitchOffNote(false);
                  setKeepKnownOnAlert(false);
                }
              });
            }
          }}
          onGroup={(on) => void change(`group:${on}`, (key) => assistant.setGroup(groupId, on, key)).then((refused) => {
            if (refused && !on && group?.on) {
              setKeepKnownOnAlert(true);
              setError("Couldn't turn it off. Sync is still on in this group.");
            } else {
              setError(refused);
            }
          })}
          onYes={() => void sayYes(null)}
          onNo={sayNo}
        />
      )}
    </>
  );

  return { onlyMe, ready: true, grown, after, tail, privateChat, composer };
}

/** The asker's own question, then what became of it. */
function PrivatePair({ question, children }: { question: string | null; children: ReactNode }) {
  return (
    <>
      {question !== null && <li className="message mine sync-question"><div className="text" dir="auto">{question}</div></li>}
      {children}
    </>
  );
}
