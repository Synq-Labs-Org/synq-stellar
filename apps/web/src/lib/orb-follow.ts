/** Tells a living orb how fast it is being carried, so that its glass can lag behind. */
import type { RefObject } from "react";
import type { Carry } from "../ui/Orb.tsx";

/** For as long as a move lasts. Returns how to stop. */
export function follow(element: HTMLElement | null, carry: RefObject<Carry | null>, duration: number): () => void {
  if (!element || typeof requestAnimationFrame !== "function") return () => {};
  const centre = (): { x: number; y: number } => {
    const box = element.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  };
  let was = centre();
  let then: number | null = null;
  let start: number | null = null;
  let frame = requestAnimationFrame(function step(now) {
    start ??= now;
    const at = centre();
    if (then !== null && now > then) {
      const seconds = Math.max(now - then, 8) / 1000;
      carry.current?.((at.x - was.x) / seconds, (at.y - was.y) / seconds);
    }
    was = at;
    then = now;
    if (now - start < duration) frame = requestAnimationFrame(step);
    else carry.current?.(0, 0);
  });
  return () => { cancelAnimationFrame(frame); carry.current?.(0, 0); };
}
