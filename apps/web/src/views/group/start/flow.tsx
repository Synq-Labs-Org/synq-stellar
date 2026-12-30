/**
 * The full-screen steps of getting started: the frame around them (Back, close, Escape, the keyboard kept inside), the
 * step named in the address, the group's orb and the three-step mark.
 */
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { coinsOf, type Mode } from "../../../lib/asset-groups.ts";
import { useGroupLook } from "../../../lib/group-look.ts";
import { CoinMark } from "../../../ui/Coin.tsx";
import { Icon } from "../../../ui/icons.tsx";
import { Orb } from "../../../ui/Orb.tsx";

export const STEPS = ["who", "lock", "agent", "editor", "review", "wait"] as const;
export type Step = (typeof STEPS)[number];

const onHash = (listener: () => void): (() => void) => {
  addEventListener("hashchange", listener);
  return () => removeEventListener("hashchange", listener);
};
const read = (): string | null => new URLSearchParams(location.hash.split("?")[1] ?? "").get("start");

/** The step the address asks for. It is in the address so that the browser's Back goes back a step. */
export function useStep(groupId: string, tab: string) {
  const asked = useSyncExternalStore(onHash, read);
  const base = `#/g/${groupId}/${tab}`;
  return {
    step: asked === null ? null : (STEPS as readonly string[]).includes(asked) ? (asked as Step) : ("wait" as const),
    go: (next: Step) => { location.hash = `${base}?start=${next}`; },
    close: () => { location.hash = base; },
  };
}

const INSIDE = "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), summary, [tabindex='0']";

export function Overlay({ label, onBack, onClose, children }: { label: string; onBack?: (() => void) | undefined; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const keys = useRef({ back: onBack, close: onClose });
  keys.current = { back: onBack, close: onClose };
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const key = (event: KeyboardEvent) => {
      // A sheet over these steps keeps the keyboard to itself.
      if (document.querySelector(".money-sheet") || event.defaultPrevented) return;
      if (event.key === "Escape") return (keys.current.back ?? keys.current.close)();
      if (event.key !== "Tab" || !box.current) return;
      const stops = [...box.current.querySelectorAll<HTMLElement>(INSIDE)];
      const first = stops[0], last = stops.at(-1);
      if (!first || !last) return;
      if (!box.current.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && (document.activeElement === first || document.activeElement === box.current)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    addEventListener("keydown", key);
    return () => { removeEventListener("keydown", key); before?.focus(); };
  }, []);
  // Each step starts at its top, with the keyboard on its name.
  useEffect(() => {
    if (!box.current || document.querySelector(".money-sheet")) return;
    box.current.scrollTop = 0;
    box.current.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  }, [label]);
  return createPortal(
    <div className="start-overlay" ref={box} role="dialog" aria-modal="true" aria-label={label}>
      <div className="start-top">
        <span className="start-brand">Sync <small>Testnet</small></span>
        <button type="button" className="icon-button start-close" aria-label="Close" onClick={onClose}><Icon name="cross" /></button>
      </div>
      {onBack && <button type="button" className="start-back" onClick={onBack}><Icon name="left" />Back</button>}
      <div className="start-column">{children}</div>
    </div>,
    document.body,
  );
}

/** The name of a step, which takes the keyboard when the step arrives. */
export const Title = ({ children }: { children: ReactNode }) => <h1 tabIndex={-1}>{children}</h1>;

/** The group's orb with its coins on it, or with what `children` says. Decoration beside what the step says. */
export function StartOrb({ groupId, mode, size = "m", children }: { groupId: string; mode: Mode | null; size?: "s" | "m" | "l"; children?: ReactNode }) {
  const look = useGroupLook(groupId);
  return (
    <div className={`start-orb start-orb-${size}`} aria-hidden="true">
      <Orb look={look} size={size === "l" ? 300 : size === "m" ? 200 : 132} spin live />
      <div className="start-orb-over">{children ?? (mode && coinsOf(mode).map((c) => <CoinMark key={c} coin={c} size={size === "s" ? 34 : 46} />))}</div>
    </div>
  );
}

const MARKS = ["Set up", "Everyone signs", "Add money"] as const;

/** Where the group is of the three steps. Only the current one is named. */
export function Mark({ at }: { at: 0 | 1 | 2 }) {
  return (
    <p className="start-mark" role="img" aria-label={`Step ${at + 1} of 3: ${MARKS[at]}`}>
      {MARKS.map((name, i) => (i === at ? <span key={name} className="now">{name}</span> : <span key={name} className={i < at ? "done" : "later"}>{i < at && <Icon name="check" size={12} />}</span>))}
    </p>
  );
}
