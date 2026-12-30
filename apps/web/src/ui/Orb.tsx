/** A group's glass orb: a picture of our own, always beside the written name, so it is decorative. */
import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import type { LiveOrb } from "../lib/live-orb.ts";
import { useStill } from "../lib/media.ts";
import halo180 from "../assets/orbs/halo-180.webp";
import halo1000 from "../assets/orbs/halo-1000.webp";
import abyss180 from "../assets/orbs/abyss-180.webp";
import abyss1000 from "../assets/orbs/abyss-1000.webp";
import ember180 from "../assets/orbs/ember-180.webp";
import ember1000 from "../assets/orbs/ember-1000.webp";
import silver180 from "../assets/orbs/silver-180.webp";
import silver1000 from "../assets/orbs/silver-1000.webp";
import violet180 from "../assets/orbs/violet-180.webp";
import violet1000 from "../assets/orbs/violet-1000.webp";
import sea180 from "../assets/orbs/sea-180.webp";
import sea1000 from "../assets/orbs/sea-1000.webp";

export type OrbLook = "halo" | "abyss" | "ember" | "silver" | "violet" | "sea";

const PICTURES: Record<OrbLook, readonly [small: string, large: string]> = {
  halo: [halo180, halo1000], abyss: [abyss180, abyss1000], ember: [ember180, ember1000],
  silver: [silver180, silver1000], violet: [violet180, violet1000], sea: [sea180, sea1000],
};
/** A group's looks. Silver is never one of them: it means idle cash, and a person's own wallet. */
const LOOKS: readonly OrbLook[] = ["halo", "abyss", "ember", "violet", "sea"];

/** The same id always gives the same orb. */
export function orbLook(seed: string): OrbLook {
  let hash = 0x811c9dc5;
  for (const c of seed) hash = Math.imul(hash ^ c.codePointAt(0)!, 0x01000193) >>> 0;
  return LOOKS[((hash ^ (hash >>> 11) ^ (hash >>> 21)) >>> 0) % LOOKS.length]!;
}

/** The living orb's code, asked for by the first large orb on screen and not before. */
let engine: Promise<typeof import("../lib/live-orb.ts")> | null = null;
const load = () => (engine ??= import("../lib/live-orb.ts").catch((error: unknown) => { engine = null; throw error; }));
let seeds = 0;

/** How fast the orb is being carried across the screen, CSS px per second. */
export type Carry = (vx: number, vy: number) => void;

interface OrbProps {
  look: OrbLook;
  size: number;
  /** One slow turn of the picture, still where motion is reduced. */
  spin?: boolean;
  className?: string;
  /** For a large orb: the glass itself moves. The picture is drawn first and stays wherever that cannot be done. */
  live?: boolean;
  /** The scale the page shows this orb at, so that it is drawn as sharp as it is seen. */
  zoom?: number;
  carry?: RefObject<Carry | null>;
}

export function Orb({ look, size, spin = false, className, live = false, zoom = 1, carry }: OrbProps) {
  const [small, large] = PICTURES[look];
  const picture = (classes: (string | false | undefined)[]) => (
    <img key={look} className={classes.filter(Boolean).join(" ") || undefined} src={size > 90 ? large : small}
      alt="" width={size} height={size} draggable={false} />
  );
  // A living orb that changes its look keeps the old picture a moment, so that the pictures blend as the glass does.
  const [shown, setShown] = useState<{ look: OrbLook; was: OrbLook | null }>({ look, was: null });
  if (shown.look !== look) setShown({ look, was: shown.look });
  if (!live) return picture(["orb", spin && "orb-spin", className]);
  return (
    <LiveGlass look={look} size={size} zoom={zoom} carry={carry} className={className}>
      {shown.was && <img key={shown.was} className="orb-was" src={PICTURES[shown.was][size > 90 ? 1 : 0]} alt="" width={size} height={size} draggable={false} />}
      {picture([spin && "orb-spin", !!shown.was && "orb-in"])}
    </LiveGlass>
  );
}

/** The picture with the living glass over it. `data-live` is set while the glass is drawn, which hides the picture. */
function LiveGlass({ look, size, zoom, carry, className, children }:
  { look: OrbLook; size: number; zoom: number; carry?: RefObject<Carry | null> | undefined; className?: string | undefined; children: React.ReactNode }) {
  const host = useRef<HTMLSpanElement>(null);
  const glass = useRef<LiveOrb | null>(null);
  const still = useStill();
  const zoomNow = useRef(zoom);
  zoomNow.current = zoom;
  const lookNow = useRef(look);
  lookNow.current = look;
  /* The diameter as shown: the box is 1.25 times the orb, as the picture is. */
  const diameter = (element: HTMLElement): number => ((element.offsetWidth || size) / 1.25) * zoomNow.current;

  useEffect(() => {
    const element = host.current;
    if (!element || still || typeof WebGLRenderingContext === "undefined") return;
    let gone = false;
    let undo = (): void => {};
    const onLive = (live: boolean): void => { element.toggleAttribute("data-live", live && !gone); };
    load().then(({ createLiveOrb }) => {
      if (gone) return;
      const canvas = document.createElement("canvas");
      element.append(canvas);
      const orb = createLiveOrb(canvas, { look: lookNow.current, size: diameter(element), seed: seeds++ % 32, onLive });
      if (!orb) return canvas.remove();
      glass.current = orb;
      if (carry) carry.current = (vx, vy) => orb.setVelocity(vx, vy);
      const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(() => orb.resize(diameter(element))) : null;
      sizes?.observe(element);

      /* The pointer, from the orb's centre, in the units the orb was given. */
      const from = (event: PointerEvent): { x: number; y: number; near: boolean } => {
        const box = element.getBoundingClientRect();
        const unit = box.width ? (diameter(element) * 1.25) / box.width : 1;
        const x = event.clientX - box.left - box.width / 2;
        const y = event.clientY - box.top - box.height / 2;
        return { x: x * unit, y: y * unit, near: Math.hypot(x, y) <= box.width / 2.5 };
      };
      const move = (event: PointerEvent): void => orb.pointer(from(event));
      const leave = (): void => orb.pointer(null);
      const press = (event: PointerEvent): void => {
        // Only a press on the orb or on what is written over it, not on something that happens to cover it.
        if (!(event.target instanceof Node) || !(element.closest(".own-orb, .pv-glass") ?? element.parentElement)?.contains(event.target)) return;
        const at = from(event);
        if (at.near) orb.press(at.x, at.y);
      };
      const lift = (event: PointerEvent): void => { if (event.pointerType === "touch") leave(); };
      addEventListener("pointermove", move, { passive: true });
      addEventListener("pointerdown", press, { passive: true });
      addEventListener("pointerup", lift, { passive: true });
      addEventListener("pointercancel", leave, { passive: true });
      document.documentElement.addEventListener("pointerleave", leave);
      undo = () => {
        removeEventListener("pointermove", move);
        removeEventListener("pointerdown", press);
        removeEventListener("pointerup", lift);
        removeEventListener("pointercancel", leave);
        document.documentElement.removeEventListener("pointerleave", leave);
        sizes?.disconnect();
        orb.destroy();
        canvas.remove();
        glass.current = null;
        if (carry) carry.current = null;
      };
    }).catch((error: unknown) => {
      // The picture is already there.
      console.warn("live orb:", error);
    });
    return () => {
      gone = true;
      undo();
      element.removeAttribute("data-live");
    };
  }, [still]);
  // The same glass changes colour: it is not made again.
  useEffect(() => { glass.current?.setLook(look); }, [look]);

  useEffect(() => { if (host.current) glass.current?.resize(diameter(host.current)); }, [zoom, size]);

  return (
    <span ref={host} className={["orb", "orb-live", className].filter(Boolean).join(" ")} style={{ "--orb": `${size}px` } as CSSProperties} aria-hidden="true">
      {children}
    </span>
  );
}
