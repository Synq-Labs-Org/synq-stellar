/** The quiet things, in a small sheet: the words again, forgetting this device, and a place for what comes later. */
import type { ReactNode } from "react";
import { Sheet } from "../../ui/Sheet.tsx";
import { Glyph } from "./parts/Glyph.tsx";
import { to } from "./route.ts";

/** Another way out, such as leaving without Sync, is one more of these, given as `extra`. */
export function More({ onClose, extra }: { onClose: () => void; extra?: ReactNode }) {
  return (
    <Sheet title="More" onClose={onClose}>
      <nav className="pv-more" aria-label="More">
        <a href={to("words")} onClick={onClose}>Show my words<Glyph name="right" size={14} /></a>
        <a href={to("forget")} onClick={onClose}>Forget on this device<Glyph name="right" size={14} /></a>
        {extra}
      </nav>
    </Sheet>
  );
}
