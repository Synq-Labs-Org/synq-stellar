/**
 * The one panel over the page: from the right, from below on a phone. The keyboard stays in it, Escape and a tap outside
 * close it, and the keyboard goes back to where it was.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icons.tsx";
import "../styles/round.css";
import "../styles/sheet.css";

/** Open sheets, the newest last. Only that one answers the keyboard: one can open over another. */
const open: HTMLElement[] = [];

const STOPS = "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary";

export function Sheet({ title, onClose, onBack, stay = false, children }: {
  title: string; onClose: () => void;
  /** For a sheet with steps: the way to the step before. */
  onBack?: (() => void) | undefined;
  /** While something is on its way, a tap outside or Escape leaves it open. The close button still closes it. */
  stay?: boolean;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const shut = useRef(() => {});
  shut.current = () => { if (!stay) onClose(); };
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.querySelector<HTMLElement>("button")?.focus();
    const own = panel.current!;
    open.push(own);
    const key = (event: KeyboardEvent) => {
      if (open.at(-1) !== own) return;
      if (event.key === "Escape") return event.defaultPrevented ? undefined : shut.current();
      if (event.key !== "Tab" || !panel.current) return;
      const stops = [...panel.current.querySelectorAll<HTMLElement>(STOPS)];
      const first = stops[0], last = stops.at(-1);
      if (!first || !last) return;
      // A step that went away may have taken the keyboard with it.
      if (!panel.current.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    addEventListener("keydown", key);
    return () => {
      removeEventListener("keydown", key);
      open.splice(open.indexOf(own), 1);
      before?.focus();
    };
  }, []);
  return createPortal(
    <>
      <div className="scrim" onClick={() => shut.current()} aria-hidden="true" />
      <div className="money-sheet" ref={panel} role="dialog" aria-modal="true" aria-label={title}>
        <header>
          {onBack && <button type="button" className="icon-button" aria-label="Back" onClick={onBack} disabled={stay}><Icon name="left" /></button>}
          <h2>{title}</h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={onClose}><Icon name="cross" /></button>
        </header>
        {children}
      </div>
    </>,
    document.body,
  );
}
