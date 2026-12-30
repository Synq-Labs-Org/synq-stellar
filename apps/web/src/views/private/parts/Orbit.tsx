/** Places around the orb and the round buttons under it. Only what exists has a place. */
import type { ReactNode } from "react";
import { Glyph, type GlyphName } from "./Glyph.tsx";

/** `slot` 1 top left, 2 top right, 3 bottom right, 4 bottom left. */
export interface Place { slot: 1 | 2 | 3 | 4; href: string; art: ReactNode; name: string; sub: ReactNode }
export interface Act { href: string; label: string; glyph: GlyphName; first?: boolean }

export function Orbit({ places, acts }: { places: readonly Place[]; acts: readonly Act[] }) {
  return (
    <>
      <i className="pv-ring" aria-hidden="true" />
      <nav className="pv-places" aria-label="Where money can go">
        {places.map((p) => (
          <a key={p.slot} className={`pv-place n${p.slot}`} href={p.href}>
            <span className="pv-art" aria-hidden="true">{p.art}</span>
            <b>{p.name}</b>
            <small>{p.sub}</small>
          </a>
        ))}
      </nav>
      <nav className="pv-acts" aria-label="Move money">
        {acts.map((a) => (
          <a key={a.label} className={a.first ? "pv-act first" : "pv-act"} href={a.href}>
            <i><Glyph name={a.glyph} size={20} /></i>{a.label}
          </a>
        ))}
      </nav>
    </>
  );
}
