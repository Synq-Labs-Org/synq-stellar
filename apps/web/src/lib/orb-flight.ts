/**
 * The new group's orb glides to where the chat keeps it, as the chat opens. A copy of the picture travels over the page
 * to wherever the chat's orb turns out to be; where motion is reduced, or nothing can animate, the chat just opens.
 */
const MS = 1000;
/** The chat's orb picture is this much larger than its button (styles/orbit.css). */
const PICTURE = 340 / 272;

export function openWithOrb(orb: HTMLElement | null, hash: string): void {
  const from = orb?.getBoundingClientRect();
  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!orb || !from?.width || reduced || typeof orb.animate !== "function") {
    location.replace(hash);
    return;
  }
  const flyer = orb.cloneNode(true) as HTMLElement;
  flyer.className = `${orb.classList.contains("orb-live") ? "orb-live " : ""}orb orb-flyer`;
  // A copy of a canvas is empty: the glass as it looks now is painted onto the copy's.
  const painted = orb.querySelector("canvas");
  const blank = flyer.querySelector("canvas");
  if (painted && blank) blank.getContext("2d")?.drawImage(painted, 0, 0);
  Object.assign(flyer.style, { left: `${from.left}px`, top: `${from.top}px`, width: `${from.width}px`, height: `${from.height}px` });
  document.body.append(flyer);
  document.documentElement.dataset.flying = "";
  location.replace(hash);

  let frames = 0;
  let done = false;
  const end = (): void => {
    if (done) return;
    done = true;
    removeEventListener("hashchange", leave);
    delete document.documentElement.dataset.flying;
    flyer.remove();
  };
  // Going somewhere else part way drops the copy at once.
  const leave = (): void => { if (location.hash !== hash) end(); };
  addEventListener("hashchange", leave);
  const seek = (): void => {
    if (done) return;
    const target = document.querySelector<HTMLElement>(".room .orb-button")?.getBoundingClientRect();
    // Two frames for the chat to measure itself; a second at most to appear at all.
    if ((!target?.width || frames < 2) && frames++ < 60) { requestAnimationFrame(seek); return; }
    if (!target?.width) { end(); return; }
    const scale = (target.width * PICTURE) / from.width;
    const x = target.left + target.width / 2 - (from.left + from.width / 2);
    const y = target.top + target.height / 2 - (from.top + from.height / 2);
    // It lifts a little as it travels, and settles.
    const flight = flyer.animate([{ transform: "none" }, { transform: `translate(${x / 2}px, ${y / 2}px) scale(${(1 + scale) / 2 * 1.1})`, offset: .5 },
      { transform: `translate(${x}px, ${y}px) scale(${scale})` }],
      { duration: MS, easing: "cubic-bezier(.66, 0, .16, 1)", fill: "forwards" });
    flight.onfinish = end;
    flight.oncancel = end;
  };
  requestAnimationFrame(seek);
}
