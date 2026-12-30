/**
 * One move: the line from the orb to the other place, with its travelling light, and the panel that says what happens.
 * A solid line is a move anyone can see; a dotted one, a move outsiders cannot. With no `end` only the panel shows.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Glyph } from "./Glyph.tsx";

export interface End {
  art: ReactNode;
  name: string;
  sub: string;
  dir: "in" | "out";
  /** `none`: nothing moves, a faint line. */
  seen: "anyone" | "hidden" | "none";
  /** What the line says, where "Hidden from outsiders" would say too much. */
  label?: string;
}

export function Move({ end, busy, title, step, line, warn, children, actions, foot }: {
  end?: End | undefined; busy?: boolean | undefined; title: string;
  /** Which part of the move this is: the keyboard goes to the heading when it changes. */
  step?: string | undefined;
  line?: ReactNode; warn?: boolean | undefined; children?: ReactNode; actions?: ReactNode; foot?: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  // One step can be drawn by another part than the last one. What already stands on the page stays; only what is in it
  // changes, so that nothing goes dark and rises again.
  const [stood] = useState(() => [document.querySelector(".pv-panel") && "panel", document.querySelector(".pv-end") && "end"].filter(Boolean).join(" "));
  // An amount to type takes the keyboard where there is a mouse; otherwise the heading does.
  useEffect(() => {
    const first = heading.current?.parentElement?.querySelector<HTMLElement>("[data-first]");
    (first ?? heading.current)?.focus({ preventScroll: true });
  }, [step ?? title]);
  return (
    <div className="pv-move" data-stood={stood || undefined} data-busy={busy ? "" : undefined} data-dir={end?.dir} data-seen={end?.seen}>
      {end && (
        <>
          <i className="pv-line" aria-hidden="true" />
          {end.seen !== "none" && <i className="pv-light" aria-hidden="true" />}
          <p className="pv-label">{end.label ?? (end.seen === "anyone" ? "Anyone sees this" : end.seen === "hidden" ? "Hidden from outsiders" : "")}</p>
          <div className="pv-end"><span className="pv-art" aria-hidden="true">{end.art}</span><b>{end.name}</b><small>{end.sub}</small></div>
        </>
      )}
      <section className="pv-panel" aria-label={title}>
        <h2 ref={heading} tabIndex={-1} className={warn ? "warn" : undefined}>{title}</h2>
        {line && <p className="pv-lead" role={warn ? "alert" : undefined}>{line}</p>}
        {children && <div className="pv-mid">{children}</div>}
        {(actions || foot) && <div className="pv-foot">{actions}{foot}</div>}
      </section>
    </div>
  );
}

/** "Who sees it", in one line. With `onOpen` it opens the whole list. */
export function Sees({ children, onOpen }: { children: ReactNode; onOpen?: () => void }) {
  const inside = <><Glyph name="eye" /><span>{children}</span></>;
  return onOpen
    ? <button type="button" className="pv-sees" onClick={onOpen}>{inside}<Glyph name="right" size={14} /></button>
    : <p className="pv-sees">{inside}</p>;
}
