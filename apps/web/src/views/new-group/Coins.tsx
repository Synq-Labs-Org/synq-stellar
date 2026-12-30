/**
 * The coins of the cards, drawn over the page so that the chosen one can leave its card for the orb (lib/coin-light
 * has the movement). Decorative: each card's name is written on it. Where motion is reduced, a coin is simply there.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { coinsOf, MODES, type Mode } from "../../lib/asset-groups.ts";
import { advance, aim, coinAt, moteAt, MOTES, resting, settled, swell, type Flight, type Point } from "../../lib/coin-light.ts";
import { CoinMark } from "../../ui/Coin.tsx";

const LIST = MODES.flatMap((mode) => coinsOf(mode).map((coin, i) => ({ key: `${mode}-${coin}`, mode, coin, pair: coinsOf(mode).length > 1 ? i : null })));
/** For each coin, where its curve bends, seen from the middle of the orb. */
const BENDS: Record<"wide" | "narrow", Record<string, Point>> = {
  wide: { "USDC_ONLY-USDC": { x: -307, y: 0 }, "XLM_ONLY-XLM": { x: 358, y: 155 }, "MIXED-USDC": { x: 308, y: 0 }, "MIXED-XLM": { x: 358, y: 30 }, "EURC_ONLY-EURC": { x: 420, y: 90 } },
  narrow: { "USDC_ONLY-USDC": { x: -233, y: 102 }, "XLM_ONLY-XLM": { x: -233, y: 102 }, "MIXED-USDC": { x: -243, y: 112 }, "MIXED-XLM": { x: -233, y: 112 }, "EURC_ONLY-EURC": { x: -240, y: 130 } },
};
/** How far each of two coins stands from the middle of the orb. */
const GAP = { wide: 22, narrow: 17 };
const SECOND_WAITS = 0.12;

export const reducedMotion = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The middle of an element, from the stage's corner, leaving out any transform still moving it. */
function middle(element: HTMLElement, stage: HTMLElement): Point {
  let x = element.offsetWidth / 2;
  let y = element.offsetHeight / 2;
  for (let at: HTMLElement | null = element; at && at !== stage; at = at.offsetParent as HTMLElement | null) {
    x += at.offsetLeft;
    y += at.offsetTop;
  }
  return { x, y };
}

export function Coins({ stage, orb, glow, mode, moving, narrow }: {
  stage: RefObject<HTMLElement | null>; orb: RefObject<HTMLElement | null>; glow: RefObject<HTMLElement | null>;
  mode: Mode | null;
  /** Only while the cards are in front of the reader; otherwise a coin is where it belongs at once. */
  moving: boolean;
  narrow: boolean;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const flights = useRef(new Map<string, Flight>(LIST.map((c) => [c.key, resting(false)])));
  const frame = useRef(0);
  const draw = useRef<() => void>(() => {});

  draw.current = () => {
    const root = stage.current;
    const centre = orb.current;
    if (!root || !centre || !layer.current) return;
    const at = middle(centre, root);
    const size = narrow ? "narrow" : "wide";
    let most = 0;
    LIST.forEach((coin, index) => {
      const flight = flights.current.get(coin.key)!;
      const element = layer.current!.children[index] as HTMLElement;
      const slot = root.querySelector<HTMLElement>(`[data-coin-from="${coin.key}"]`);
      const home = slot ? middle(slot, root) : at;
      const inOrb = { x: at.x + (coin.pair === null ? 0 : (coin.pair ? 1 : -1) * GAP[size]), y: at.y };
      const bend = { x: at.x + BENDS[size][coin.key]!.x, y: at.y + BENDS[size][coin.key]!.y };
      const is = coinAt(flight.p, home, inOrb);
      element.style.transform = `translate(${is.x}px, ${is.y}px)`;
      const face = element.firstElementChild as HTMLElement;
      face.style.transform = `scale(${is.scale})`;
      face.style.opacity = String(is.opacity);
      face.style.filter = is.blur > 0.05 ? `blur(${is.blur}px)` : "none";
      for (let i = 0; i < MOTES; i++) {
        const mote = element.children[i + 1] as HTMLElement;
        const m = moteAt(i, flight.p, home, bend, inOrb);
        mote.style.opacity = String(m.opacity);
        mote.style.transform = `translate(${m.x - is.x}px, ${m.y - is.y}px) scale(${m.scale})`;
      }
      most = Math.max(most, swell(flight.p));
    });
    if (glow.current) glow.current.style.transform = `scale(${1 + most * 0.05})`;
  };

  useLayoutEffect(() => {
    const jump = !moving || reducedMotion() || typeof requestAnimationFrame !== "function";
    for (const coin of LIST) {
      const on = coin.mode === mode;
      const was = flights.current.get(coin.key)!;
      flights.current.set(coin.key, jump ? resting(on) : aim(was, on, coin.pair === 1 ? SECOND_WAITS : 0));
    }
    cancelAnimationFrame(frame.current);
    draw.current();
    if (jump) return;
    let then = 0;
    const tick = (now: number): void => {
      const dt = then ? Math.min(0.034, Math.max(0, (now - then) / 1000)) : 0;
      then = now;
      for (const [key, flight] of flights.current) flights.current.set(key, dt ? advance(flight, dt) : flight);
      draw.current();
      if ([...flights.current.values()].some((f) => !settled(f))) frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame.current);
  }, [mode, moving, narrow]);

  // The page settles after it is first drawn, and again whenever its size changes.
  useEffect(() => {
    const again = (): void => draw.current();
    const late = setTimeout(again, 0);
    addEventListener("resize", again);
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(again) : null;
    if (stage.current) watch?.observe(stage.current);
    return () => { clearTimeout(late); removeEventListener("resize", again); watch?.disconnect(); };
  }, [stage]);

  return (
    <div className="new-coins" ref={layer} aria-hidden="true">
      {LIST.map((c) => (
        <span key={c.key} className="new-fly" data-coin={c.coin} data-pair={c.pair ?? undefined} data-on={c.mode === mode ? "" : undefined}>
          <span className="new-fly-face"><CoinMark coin={c.coin} size={56} /></span>
          {Array.from({ length: MOTES }, (_, i) => <i key={i} className="new-mote" />)}
        </span>
      ))}
    </div>
  );
}
