/** The small parts of a panel: buttons, rows, notes, the step list and the tick. */
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Glyph, type GlyphName } from "./Glyph.tsx";

/**
 * The panel's button. The next screen's button stands where this one stood, so the second click of a double click is
 * dropped: it was not aimed at what is there now.
 */
export function Press({ kind = "pri", onClick, ...button }: { kind?: "pri" | "ghost" | "plain" } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" {...button} className={`pv-press ${kind}`} onClick={(event) => (event.detail > 1 ? event.preventDefault() : onClick?.(event))} />;
}

export function Rows({ items }: { items: readonly (readonly [string, ReactNode])[] }) {
  return <dl className="pv-rows">{items.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
}

export function Who({ rows }: { rows: readonly (readonly [string, string])[] }) {
  return <dl className="pv-who">{rows.map(([name, sees]) => <div key={name}><dt><bdi>{name}</bdi></dt><dd>{sees}</dd></div>)}</dl>;
}

export function Note({ warn, children }: { warn?: boolean; children: ReactNode }) {
  return <p className={warn ? "pv-note warn" : "pv-note"}>{warn && <Glyph name="warn" />}<span>{children}</span></p>;
}

export function Tick({ glyph = "check" }: { glyph?: GlyphName }) {
  return <p className="pv-tick" aria-hidden="true"><Glyph name={glyph} size={30} width={1.6} /></p>;
}

/** `at`: the step under way, from 0; the length of the list when all are done. */
export function Steps({ names, at, small }: { names: readonly string[]; at: number; small?: string | undefined }) {
  return (
    <ol className="pv-steps" aria-live="polite">
      {names.map((name, i) => (
        <li key={name} className={i < at ? "done" : i === at ? "now" : undefined} aria-current={i === at ? "step" : undefined}>
          <i aria-hidden="true">{i < at && <Glyph name="check" size={12} width={2} />}</i>
          {name}
          {i < at && <span className="sr-only">, done</span>}
          {i === at && small && <small>{small}</small>}
        </li>
      ))}
    </ol>
  );
}
