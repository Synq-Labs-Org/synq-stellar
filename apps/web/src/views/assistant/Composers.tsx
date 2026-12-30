/**
 * Two message boxes, kept apart on purpose. The group's box is given only the group's words and the way to post them;
 * the private box is given only the private words and the way to ask Sync alone. Neither can reach the other's.
 */
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { textProblem } from "../../lib/plain.ts";
import { mentionsSync } from "../../lib/assistant.ts";
import { useCaret, type Caret } from "../../ui/Conversation.tsx";
import { Icon } from "../../ui/icons.tsx";
import { Lock, Pearl } from "./Pearl.tsx";
import "../../styles/chat.css";
import "../../styles/assistant.css";

/** What the person is writing to call Sync, at the end of the box: "@", "@s" … "@sync". */
const CALLING = /(^|\s)@(s(y(n(c)?)?)?)?$/i;

export function GroupComposer({ value, onChange, onSend, onOnlyMe, onSettings, lead, off = null, warning, caret, seeing }: {
  value: string;
  onChange: (value: string) => void;
  onSend: (text: string) => void;
  /** Takes these words, if any, to the private box. */
  onOnlyMe?: ((words: string) => void) | undefined;
  onSettings?: (() => void) | undefined;
  lead?: ReactNode;
  /** Why Sync cannot be asked here just now, or null. Without `onOnlyMe` there is nothing of Sync's in the box. */
  off?: string | null;
  /** A note above the box, such as that private words are still waiting. */
  warning?: ReactNode;
  /** Set when this box takes the place of the plain one while somebody types in it. */
  caret?: { current: Caret | null } | undefined;
  /** "Who can see this" for a question to the whole group, beside the note that says who sees it. */
  seeing?: ReactNode;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  useCaret(box, caret);
  const [asked, setAsked] = useState(false);
  const [shut, setShut] = useState<string | null>(null);
  const [chosen, setChosen] = useState(0);
  const [refused, setRefused] = useState<string | null>(null);
  const menu = useId();
  const sync = !!onOnlyMe;
  const calling = sync && CALLING.test(value) && shut !== value;
  const open = asked || calling;
  const rest = (): string => value.replace(CALLING, "$1");
  const close = (): void => { setAsked(false); setShut(value); setChosen(0); };

  const options = [
    { name: "Sync", note: off ?? "Everyone sees it", run: () => { onChange(`${rest()}${rest() && !/\s$/.test(rest()) ? " " : ""}@Sync `); close(); } },
    { name: "Sync, only me", note: off ?? "The group doesn’t see it", run: () => { close(); onChange(""); onOnlyMe?.(rest().trim()); } },
    { name: "Sync settings", note: "Your yes, and this group's switch", run: () => { close(); if (calling) onChange(rest()); onSettings?.(); } },
  ];

  const submit = (): void => {
    if (!value.trim()) return;
    const problem = textProblem(value);
    setRefused(problem);
    if (problem) return;
    onSend(value);
    onChange("");
    close();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (open && !event.nativeEvent.isComposing) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        return setChosen((at) => (at + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
      }
      if (event.key === "Enter" || event.key === "Tab" && !event.shiftKey) { event.preventDefault(); return options[chosen]!.run(); }
      if (event.key === "Escape") { event.preventDefault(); return close(); }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
  };

  return (
    <>
      {refused && <p className="notice notice-warn" role="alert">{refused}</p>}
      <div className="sync-dock">
        {open ? (
          <ul className="sync-menu" id={menu} role="listbox" aria-label="Ask Sync">
            {options.map((option, index) => (
              <li key={option.name} id={`${menu}-${index}`} role="option" aria-selected={index === chosen}
                onPointerDown={(e) => e.preventDefault()} onClick={option.run}>
                {index === 2 ? <span className="sync-menu-mark"><Icon name="swap" /></span> : index === 1 ? <span className="sync-menu-mark"><Lock size={16} /></span> : <Pearl size={26} dim={off !== null} />}
                <span><b>{option.name}</b><small>{option.note}</small></span>
              </li>
            ))}
          </ul>
        ) : warning ? warning : sync && mentionsSync(value) ? (
          <p className="sync-hint">
            <span>{off ?? "Everyone sees this and the answer."}</span>
            {seeing}
            <button type="button" onClick={() => { const words = value.replace(/(^|\s)@sync\b[,:]?\s*/gi, "$1").trim(); onChange(""); onOnlyMe?.(words); }}>Ask only me</button>
          </p>
        ) : null}
        <form className="composer" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          {/* With Sync the picture at the start of the box is Sync's own, and it asks. */}
          {!sync && lead}
          {sync && <button type="button" className="sync-ask" aria-label="Ask Sync" aria-expanded={open} onClick={(e) => {
            if (open) return close();
            setShut(null);
            setAsked(true);
            // The arrows and Enter are read by the box. Not after a tap, which would raise a phone's keyboard.
            if (e.detail === 0) box.current?.focus();
          }}>
            <Pearl size={28} dim={off !== null} />
          </button>}
          <label htmlFor="draft" className="sr-only">Message</label>
          <textarea ref={box} id="draft" value={value} maxLength={4000} rows={1} placeholder="Message the group"
            aria-invalid={refused !== null || undefined} aria-controls={open ? menu : undefined}
            aria-activedescendant={open ? `${menu}-${chosen}` : undefined}
            onChange={(e) => { onChange(e.target.value); setRefused(null); setShut(null); }} onBlur={close} onKeyDown={onKeyDown} />
          <button type="submit" className="send" disabled={!value.trim()} aria-label="Send"><Icon name="up" size={17} /></button>
        </form>
      </div>
    </>
  );
}

export function PrivateComposer({ value, onChange, onAsk, busy, error }: {
  value: string; onChange: (value: string) => void;
  /** Asks Sync alone. This box has no way to post to the group. */
  onAsk: (question: string) => void;
  busy: boolean; error: string | null;
}) {
  const submit = (): void => { if (value.trim() && !busy) onAsk(value); };
  return (
    <>
      {error && <p className="notice notice-warn" role="alert">{error}</p>}
      <form className="composer sync-private-box" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <span className="sync-private-mark"><Lock size={18} /></span>
        <label htmlFor="private-draft" className="sr-only">Question only you see</label>
        <textarea id="private-draft" value={value} maxLength={4000} rows={1} placeholder="The group won’t see this" autoComplete="off"
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }} />
        <button type="submit" className="primary" disabled={!value.trim() || busy}>{busy ? "Asking…" : "Ask privately"}</button>
      </form>
    </>
  );
}
