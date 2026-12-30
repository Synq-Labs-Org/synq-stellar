/** What a group chat and a direct chat share: the box one writes in, and messages not yet confirmed. */
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ApiFailure } from "../lib/api.ts";
import { explain } from "../lib/messages.ts";
import { textProblem } from "../lib/plain.ts";
import { Icon } from "./icons.tsx";
import "../styles/chat.css";

export interface Outgoing { key: string; text: string; error: string | null }

/** `post` sends one message. The idempotency key is the message ID, so retrying cannot post twice. */
export function useOutbox(post: (text: string, key: string) => Promise<void>) {
  const [outbox, setOutbox] = useState<Outgoing[]>([]);
  const sender = useRef(post);
  sender.current = post;

  async function send(message: Outgoing): Promise<void> {
    setOutbox((list) => [...list.filter((m) => m.key !== message.key), { ...message, error: null }]);
    try {
      await sender.current(message.text, message.key);
      setOutbox((list) => list.filter((m) => m.key !== message.key));
    } catch (failure) {
      const code = failure instanceof ApiFailure ? failure.code : "CLIENT";
      setOutbox((list) => list.map((m) => (m.key === message.key ? { ...m, error: explain(code) } : m)));
    }
  }
  return { outbox, send };
}

export function Unsent({ outbox, onRetry }: { outbox: readonly Outgoing[]; onRetry: (message: Outgoing) => void }) {
  return outbox.map((message) => (
    <li key={message.key} className="message mine unsent">
      <div className="meta">
        <span>{message.error ? "Not confirmed by the server" : "Sending…"}</span>
        {message.error && (
          <>
            <span className="bad">{message.error}</span>
            <button type="button" onClick={() => onRetry(message)}>Retry</button>
          </>
        )}
      </div>
      <div className="text" dir="auto">{message.text}</div>
    </li>
  ));
}

/** Where the cursor was in a message box that had the keyboard and was taken away, for the box that takes its place. */
export interface Caret { start: number; end: number }
export function useCaret(box: RefObject<HTMLTextAreaElement | null>, caret?: { current: Caret | null }): void {
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || !caret) return;
    if (caret.current) {
      element.focus();
      element.setSelectionRange(caret.current.start, caret.current.end);
      caret.current = null;
    }
    // Runs before the box leaves the page.
    return () => { if (document.activeElement === element) caret.current = { start: element.selectionStart, end: element.selectionEnd }; };
  }, [box, caret]);
}

export function Composer({ placeholder, onSend, lead, held, initial = "" }: {
  placeholder: string; onSend: (text: string) => void; lead?: ReactNode;
  /** The words kept by the page, where another box may take this one's place. */
  held?: { value: string; onChange: (value: string) => void; caret: { current: Caret | null } };
  /** Words already in the box, for the person to send or not. */
  initial?: string;
}) {
  const own = useState(initial);
  const draft = held?.value ?? own[0];
  const setDraft = held?.onChange ?? own[1];
  const box = useRef<HTMLTextAreaElement>(null);
  useCaret(box, held?.caret);
  const [refused, setRefused] = useState<string | null>(null);
  const submit = (): void => {
    if (!draft.trim()) return;
    const problem = textProblem(draft);
    setRefused(problem);
    // What was typed stays in the box.
    if (problem) return;
    onSend(draft);
    setDraft("");
  };
  return (
    <>
    {refused && <p className="notice notice-warn" role="alert">{refused}</p>}
    <form className="composer" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      {lead}
      <label htmlFor="draft" className="sr-only">Message</label>
      <textarea ref={box} id="draft" value={draft} maxLength={4000} rows={1} placeholder={placeholder}
        aria-invalid={refused !== null || undefined}
        onChange={(e) => { setDraft(e.target.value); setRefused(null); }}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }} />
      <button type="submit" className="send" disabled={!draft.trim()} aria-label="Send"><Icon name="up" size={17} /></button>
    </form>
    </>
  );
}
