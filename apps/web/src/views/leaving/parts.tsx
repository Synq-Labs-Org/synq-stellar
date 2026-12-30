/** The pieces the leave, remove and erase dialogs are made of. */
import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../../ui/icons.tsx";
import "./leaving.css";

const PATHS = {
  clock: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3l2 1.5",
  safe: "M8 2l5 2v4c0 3-2.2 5-5 6-2.8-1-5-3-5-6V4zM5.8 8l1.6 1.6L10.5 6.5",
  info: "M8 7.2v4M8 4.8v.1M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8z",
  leave: "M6.5 2.5h-3v11h3M10 5l3 3-3 3M13 8H6.5",
  erase: "M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.7 9h5.6l.7-9",
  dots: "M3.5 8h.1M8 8h.1M12.5 8h.1",
} as const;

export function Glyph({ name, size = 18, width = 1.5 }: { name: keyof typeof PATHS; size?: number; width?: number }) {
  return (
    <svg className="glyph" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path d={PATHS[name]} fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const STOPS = "button:not(:disabled), a[href], input:not(:disabled)";

/**
 * A question in the middle of the page, from below on a phone. The keyboard starts on the safe button (`data-safe`) each
 * time the step changes, stays inside, and goes back where it was.
 */
export function Question({ title, step, onClose, locked = false, children }: {
  title: string; step: string; onClose: () => void; locked?: boolean; children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const shut = useRef(() => {});
  shut.current = () => { if (!locked) onClose(); };
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!event.defaultPrevented) { event.preventDefault(); shut.current(); }
        return;
      }
      if (event.key !== "Tab" || !panel.current) return;
      const stops = [...panel.current.querySelectorAll<HTMLElement>(STOPS)];
      const first = stops[0], last = stops.at(-1);
      if (!first || !last) return;
      if (!panel.current.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    addEventListener("keydown", key);
    return () => { removeEventListener("keydown", key); if (before?.isConnected) before.focus(); };
  }, []);
  useEffect(() => {
    const box = panel.current;
    (box?.querySelector<HTMLElement>("[data-safe]:not(:disabled)") ?? box?.querySelector<HTMLElement>("button:not(:disabled)") ?? box)?.focus();
  }, [step]);
  return createPortal(
    <>
      <div className="scrim" onClick={() => shut.current()} aria-hidden="true" />
      <div className="question" ref={panel} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        <header>
          <h2>{title}</h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={onClose} disabled={locked}><Icon name="cross" /></button>
        </header>
        {children}
      </div>
    </>,
    document.body,
  );
}

/** The line with a shield: what the action does not do. */
export const Safe = ({ children }: { children: ReactNode }) => <p className="q-safe"><Glyph name="safe" /><span>{children}</span></p>;
export const Warn = ({ children }: { children: ReactNode }) => <p className="q-warn"><Glyph name="info" /><span>{children}</span></p>;
export const Foot = ({ children }: { children: ReactNode }) => <div className="q-foot">{children}</div>;
export const Status = ({ children }: { children: ReactNode }) => <p className="q-checking" role="status"><i aria-hidden="true" />{children}</p>;
