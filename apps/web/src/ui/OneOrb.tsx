/**
 * The orb of a person's own money, one and the same on the Wallet and on the Private page. It is made once and carried
 * from one page's slot to the other's, so switching between them is not a cut: the glass goes on moving and only travels
 * to where the next page keeps it, while what stands around it fades in. With reduced motion it is simply there. A page
 * drawn without the provider, as in a story or a test, has an orb of its own.
 */
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Orb } from "./Orb.tsx";

const MS = 800;
const EASING = "cubic-bezier(.66, 0, .16, 1)";

interface Shown { size: number; zoom: number }
interface Keeper {
  /** Puts the orb into this slot; the returned function takes it out again. */
  take(slot: HTMLElement): () => void;
  show(shown: Shown): void;
}

const KeeperContext = createContext<Keeper | null>(null);

const reduced = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function glide(host: HTMLElement, from: DOMRect): void {
  if (reduced() || typeof host.animate !== "function") return;
  const to = host.getBoundingClientRect();
  if (!to.width) return;
  // The page may show its slot smaller than it is laid out; a translation is in the slot's own pixels.
  const unit = to.width / (host.offsetWidth || to.width);
  const x = (from.left + from.width / 2 - to.left - to.width / 2) / unit;
  const y = (from.top + from.height / 2 - to.top - to.height / 2) / unit;
  host.animate([{ transform: `translate(${x}px, ${y}px) scale(${from.width / to.width})` }, { transform: "none" }],
    { duration: MS, easing: EASING });
  // What stands around it comes in as it travels (views/private/private.css).
  document.documentElement.setAttribute("data-orb-moving", "");
  setTimeout(() => document.documentElement.removeAttribute("data-orb-moving"), MS);
}

export function OneOrbProvider({ children }: { children: ReactNode }) {
  const [slots, setSlots] = useState(0);
  const [shown, setShown] = useState<Shown>({ size: 340, zoom: 1 });
  const [{ host, keeper }] = useState(() => {
    const host = document.createElement("div");
    host.className = "one-orb";
    let left: { box: DOMRect; at: number } | null = null;
    const keeper: Keeper = {
      take(slot) {
        slot.append(host);
        setSlots((n) => n + 1);
        // Only from a page that was left just now: one and the same change of address.
        if (left && performance.now() - left.at < 200) glide(host, left.box);
        left = null;
        return () => {
          const box = host.getBoundingClientRect();
          left = box.width ? { box, at: performance.now() } : null;
          host.remove();
          setSlots((n) => n - 1);
        };
      },
      show: (next) => setShown((was) => (was.size === next.size && was.zoom === next.zoom ? was : next)),
    };
    return { host, keeper };
  });
  return (
    <KeeperContext.Provider value={keeper}>
      {children}
      {slots > 0 && createPortal(<Orb look="silver" size={shown.size} zoom={shown.zoom} spin live />, host)}
    </KeeperContext.Provider>
  );
}

export function OneOrb({ size, zoom = 1 }: Partial<Shown> & { size: number }) {
  const keeper = useContext(KeeperContext);
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { keeper?.show({ size, zoom }); }, [keeper, size, zoom]);
  useLayoutEffect(() => (keeper && slot.current ? keeper.take(slot.current) : undefined), [keeper]);
  if (!keeper) return <div className="one-orb-slot"><div className="one-orb"><Orb look="silver" size={size} zoom={zoom} spin live /></div></div>;
  return <div ref={slot} className="one-orb-slot" />;
}
