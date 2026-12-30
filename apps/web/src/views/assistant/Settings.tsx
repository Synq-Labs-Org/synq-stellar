/** Sync's settings in one group: own switch, one's own yes, the group's switch, and what it can and cannot do. */
import { useEffect, useRef, useState } from "react";
import type { AssistantNotice } from "./types.ts";
import type { MemoryView } from "./Memory.tsx";
import { Icon } from "../../ui/icons.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { YesCard, type YesKind } from "./YesCard.tsx";
import "../../styles/assistant.css";

export type OwnSwitchState = "ON" | "OFF" | "UNSET" | "UNKNOWN";
export type StatusState = "ok" | "loading" | "offline" | "error" | "unknown";

const OWN_NOTES: Record<OwnSwitchState, string> = {
  ON: "On · Group yes applies. Private questions work.",
  UNSET: "Not set · Group yes applies there. Private questions need this on.",
  OFF: "Off · Nothing of yours goes to Sync in any group or in private.",
  UNKNOWN: "Not known",
};

const STATUS_LINES: Partial<Record<StatusState, string>> = {
  loading: "Checking Sync's settings…",
  offline: "You're offline. Settings can't be checked right now.",
  error: "Couldn't load Sync's settings.",
  unknown: "Sync's settings aren't known right now.",
};

export function Settings({
  consented, groupOn, allowed, notice, ownNotice, busy, error, asking, yesKind = "group",
  ownSwitch = "UNKNOWN", statusState = "ok", noticeChanged = false, newLines = [], ownNoticeChanged = false, ownNewLines = [], ownSwitchOffNote = false,
  onClose, onRead, onGroup, onOwnSwitch, onTurnOnOwnSwitch, onRetryStatus, onYes, onNo, memory,
  rememberedOpen, onRememberedChange,
}: {
  consented: boolean | null;
  groupOn: boolean | null;
  allowed: boolean | null;
  notice: AssistantNotice;
  ownNotice?: AssistantNotice | null;
  busy: boolean;
  error: string | null;
  /** The notice is open and waits for a yes. */
  asking: boolean;
  yesKind?: YesKind;
  ownSwitch?: OwnSwitchState;
  statusState?: StatusState;
  /** True when the group notice changed since the person's earlier yes. */
  noticeChanged?: boolean;
  newLines?: readonly string[];
  /** True when the own-switch notice changed while the card was open. */
  ownNoticeChanged?: boolean;
  ownNewLines?: readonly string[];
  /** True immediately after the server returned OWN_SWITCH_OFF on a group consent. */
  ownSwitchOffNote?: boolean;
  onClose: () => void;
  onRead: (read: boolean) => void;
  onGroup: (on: boolean) => void;
  onOwnSwitch?: (on: boolean) => void;
  onTurnOnOwnSwitch?: () => void;
  onRetryStatus?: () => void;
  onYes: () => void;
  onNo: () => void;
  /** "What Sync remembers", behind its row. It needs no yes and no switch. */
  memory: MemoryView;
  rememberedOpen?: boolean;
  onRememberedChange?: (open: boolean) => void;
}) {
  const [innerRemembered, setInnerRemembered] = useState(false);
  const remembered = rememberedOpen ?? innerRemembered;
  const setRemembered = onRememberedChange ?? setInnerRemembered;
  const first = useRef<HTMLDivElement>(null);
  const turned = useRef(false);
  const yesByKeys = useRef(false);
  const turnOnByKeys = useRef(false);
  const wasAsking = useRef(asking);
  const lastYesKind = useRef(yesKind);
  const showPausedYes = (consented === true && ownSwitch === "OFF") || ownSwitchOffNote;
  const wasPaused = useRef(showPausedYes);
  // The row that was pressed is gone: the keyboard goes to the top of what took its place.
  useEffect(() => {
    if (turned.current) first.current?.closest("[role=dialog]")?.querySelector<HTMLElement>("button")?.focus();
    turned.current = true;
  }, [remembered]);
  // Follow with the focus only when the keyboard answered the yes card in Settings.
  useEffect(() => {
    if (asking) lastYesKind.current = yesKind;
    if (wasAsking.current && !asking && yesByKeys.current) {
      yesByKeys.current = false;
      const groupName = lastYesKind.current === "own" ? "My own switch" : "Read my words";
      const buttonName = lastYesKind.current === "own" ? "On" : "Yes";
      const group = first.current?.querySelector<HTMLElement>(`[role="group"][aria-label="${groupName}"]`);
      const target = [...(group?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((b) => b.textContent === buttonName);
      target?.focus();
    }
    wasAsking.current = asking;
  }, [asking, yesKind]);
  useEffect(() => {
    if (wasPaused.current && !showPausedYes && turnOnByKeys.current) {
      turnOnByKeys.current = false;
      const group = first.current?.querySelector<HTMLElement>('[role="group"][aria-label="My own switch"]');
      const target = [...(group?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((b) => b.textContent === "On");
      target?.focus();
    }
    wasPaused.current = showPausedYes;
  }, [showPausedYes]);

  const statusLine = STATUS_LINES[statusState];
  const readUnknown = consented === null;
  const groupUnknown = groupOn === null;
  const activeNotice = yesKind === "own" ? (ownNotice ?? { version: 0, lines: [] }) : notice;
  const activeChanged = yesKind === "own" ? ownNoticeChanged : noticeChanged;
  const activeNewLines = yesKind === "own" ? ownNewLines : newLines;
  // Turning off the own switch is always possible in one press, even when the notice could not be read.
  const canTurnOwnOn = !busy && !!onOwnSwitch && ownSwitch !== "UNKNOWN";
  const canTurnOwnOff = !busy && !!onOwnSwitch;

  return (
    <Sheet title={remembered ? "What Sync remembers" : "Sync"} onClose={onClose} onBack={remembered ? () => setRemembered(false) : undefined}>
      {remembered ? <div className="sync-settings" ref={first}>{memory.panel}</div> : <div className="sync-settings" ref={first}>
        {statusLine && (
          <p className="sync-note" role="status">
            {statusLine}
            {statusState !== "loading" && onRetryStatus && (
              <button type="button" className="link" onClick={onRetryStatus}>Try again</button>
            )}
          </p>
        )}

        <div className="sync-setting" role="group" aria-label="My own switch">
          <span><b>My own switch</b><small>{OWN_NOTES[ownSwitch]}</small></span>
          <button type="button" aria-pressed={ownSwitch === "ON"} disabled={!canTurnOwnOn}
            onClick={() => { if (ownSwitch !== "ON") onOwnSwitch?.(true); }}>On</button>
          <button type="button" aria-pressed={ownSwitch === "OFF"} disabled={!canTurnOwnOff}
            onClick={() => { if (ownSwitch !== "OFF") onOwnSwitch?.(false); }}>Off</button>
        </div>

        <TriChoice
          title="Read my words"
          note={readUnknown ? "Not known" : "Only mine, in this group"}
          state={noticeChanged && !consented ? null : consented}
          words={["Yes", "No"]}
          disabled={busy || readUnknown || (allowed === false && !consented)}
          onChange={onRead}
        />

        {showPausedYes && (
          <p className="sync-note sync-change" role="status">
            Your yes is kept, but nothing you write is read because your own switch is off.
            {onTurnOnOwnSwitch && (
              <button type="button" className="link" disabled={busy} onClick={(e) => { turnOnByKeys.current = e.detail === 0; onTurnOnOwnSwitch(); }}>Turn on my switch</button>
            )}
          </p>
        )}

        {consented === false && noticeChanged && !asking && (
          <p className="sync-note sync-change" role="status">
            The text has changed since your yes. Sync reads nothing of yours until you agree again.
            <button type="button" className="link" disabled={busy || allowed === false} onClick={() => onRead(true)}>Read what's new</button>
          </p>
        )}

        {asking && (
          <div onClickCapture={(e) => { yesByKeys.current = e.detail === 0; }}>
            <YesCard
              kind={yesKind}
              lines={activeNotice.lines}
              loading={statusState === "loading" && activeNotice.lines.length === 0}
              changed={activeChanged}
              newLines={activeNewLines}
              busy={busy}
              error={error}
              onYes={onYes}
              onNo={onNo}
            />
          </div>
        )}

        <TriChoice
          title="Sync in this group"
          note={groupUnknown ? "Not known" : "For everyone in it"}
          state={groupOn}
          words={["On", "Off"]}
          disabled={busy || groupUnknown || allowed !== true}
          onChange={onGroup}
        />

        {allowed === false && <p className="sync-note">Sync's AI is not open to this group yet.</p>}
        {error && !asking && <p className="sync-warn" role="alert">{error}</p>}
        <p className="sync-note">Any member can switch Sync off for the group, and any other can switch it on again. Your own off always holds.</p>
        <button type="button" className="sync-navrow" onClick={() => setRemembered(true)}>
          <span>What Sync remembers</span>{memory.count !== null && <small>{memory.count}</small>}<Icon name="right" size={16} />
        </button>
        <h3>What it can do</h3>
        <ul><li>Answer questions about this group</li><li>Show what each sentence rests on</li><li>Tell you what you missed</li></ul>
        <h3>What it cannot do</h3>
        <ul><li>Move money, sign or approve</li><li>Give advice</li><li>Read anybody who has not said yes</li></ul>
      </div>}
    </Sheet>
  );
}

/** A two-button choice where `null` (not set or not known) leaves neither button pressed. */
function TriChoice({ title, note, state, words, disabled, onChange }: {
  title: string; note: string; state: boolean | null; words: readonly [string, string]; disabled: boolean; onChange: (on: boolean) => void;
}) {
  return (
    <div className="sync-setting" role="group" aria-label={title}>
      <span><b>{title}</b><small>{note}</small></span>
      {words.map((word, index) => {
        const value = index === 0;
        const pressed = state === value;
        return (
          <button key={word} type="button" aria-pressed={pressed} disabled={disabled}
            onClick={() => { if (!pressed) onChange(value); }}>{word}</button>
        );
      })}
    </div>
  );
}
