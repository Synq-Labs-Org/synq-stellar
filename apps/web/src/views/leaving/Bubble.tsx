/**
 * A message's words with what can be done with them. On one's own: copy and erase, from "⋯", a right click, Enter on the
 * message, or a long press. On somebody else's: copy. An erased message offers nothing.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Icon } from "../../ui/icons.tsx";
import { EraseMessage, type Erasable } from "./EraseMessage.tsx";
import { Glyph } from "./parts.tsx";
import "./leaving.css";

/** As long as a finger is held before the menu opens. */
export const HOLD_MS = 480;

export function Bubble({ text, erased = false, erase = null }: {
  text: string; erased?: boolean;
  /** Set on the reader's own message: what erasing it needs. */
  erase?: Erasable | null;
}) {
  const [menu, setMenu] = useState(false);
  const [asking, setAsking] = useState(false);
  const [said, setSaid] = useState("");
  const words = useRef<HTMLDivElement>(null);
  const items = useRef<HTMLDivElement>(null);
  const hold = useRef<ReturnType<typeof setTimeout>>(undefined);
  const release = () => clearTimeout(hold.current);
  useEffect(() => release, []);

  const close = (back = true) => { setMenu(false); if (back) words.current?.focus(); };
  useEffect(() => {
    if (!menu) return;
    items.current?.querySelector("button")?.focus();
    const outside = (event: Event) => { if (!items.current?.contains(event.target as Node)) setMenu(false); };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [menu]);

  if (erased) return <div className="bubble"><div className="text erased" dir="auto" tabIndex={-1} ref={words}>{text}</div></div>;

  const open = () => { release(); setSaid(""); setMenu(true); };
  const press = (event: PointerEvent) => { if (event.pointerType === "touch" || event.pointerType === "pen") hold.current = setTimeout(open, HOLD_MS); };
  const key = (event: KeyboardEvent) => {
    if (["Enter", " ", "ContextMenu"].includes(event.key) || (event.key === "F10" && event.shiftKey)) { event.preventDefault(); open(); }
  };
  const inMenu = (event: KeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key === "Tab") { setMenu(false); return; }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const all = [...items.current!.querySelectorAll("button")];
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    all[(at + (event.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
  };
  const copy = () => {
    close();
    void (navigator.clipboard?.writeText(text) ?? Promise.reject(new Error("no clipboard")))
      .then(() => setSaid("Copied"), () => setSaid("Could not copy"));
  };

  return (
    <div className="bubble" data-open={menu || asking ? "" : undefined}>
      {erase && (
        <button type="button" className="more" aria-label="Actions for your message" aria-haspopup="menu" aria-expanded={menu} tabIndex={-1} onClick={() => (menu ? close() : open())}>
          <Glyph name="dots" width={2.4} />
        </button>
      )}
      <div className="text" dir="auto" tabIndex={0} ref={words} onKeyDown={key}
        // Words the reader has selected keep the browser's own menu.
        onContextMenu={(e) => { if (window.getSelection()?.toString()) return; e.preventDefault(); open(); }}
        onPointerDown={press} onPointerUp={release} onPointerLeave={release} onPointerMove={release} onPointerCancel={release}>
        {text}
      </div>
      {menu && (
        <div className="bubble-menu" role="menu" aria-label="Message actions" ref={items} onKeyDown={inMenu}>
          <button type="button" role="menuitem" onClick={copy}><Icon name="copy" />Copy</button>
          {erase && <button type="button" role="menuitem" className="bad" onClick={() => { close(); setAsking(true); }}><Glyph name="erase" size={16} />Erase</button>}
        </div>
      )}
      <span className="sr-only" role="status">{said}</span>
      {asking && erase && <EraseMessage message={erase} onClose={() => { setAsking(false); words.current?.focus(); }} />}
    </div>
  );
}
