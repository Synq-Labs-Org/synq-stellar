/**
 * The group's one living orb on the five tabs. A page says where it stands with `<OrbSlot>`; the orb itself belongs to
 * the frame, so that it travels from one tab's place to the next, growing or shrinking, without being made again. It is
 * decoration: what a slot's children say is the page's.
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useGroupLook } from "../../lib/group-look.ts";
import { useStill } from "../../lib/media.ts";
import { follow } from "../../lib/orb-follow.ts";
import { Orb, type Carry } from "../../ui/Orb.tsx";
import "./frame.css";

/** The box the orb is made at; it is scaled to the slot it stands in. */
const BOX = 340;
/** As long as the travel in frame.css. */
const TRAVEL = 700;

type Place = (slot: HTMLElement) => () => void;
const Stage = createContext<Place | null>(null);

/** Where the orb stands on this page. `large` on Money, `small` on the others. Without a frame it is an empty place. */
export function OrbSlot({ size, children }: { size: "large" | "small"; children?: ReactNode }) {
  const place = useContext(Stage);
  const ref = useCallback((slot: HTMLDivElement) => place?.(slot), [place]);
  return (
    <div className={`orb-slot orb-slot-${size}`} ref={ref}>
      {children && <div className="orb-over">{children}</div>}
    </div>
  );
}

/** A slot's middle and width, from the frame's corner. Offsets, not boxes on screen: a page arriving is moved by a transform. */
function measure(slot: HTMLElement, frame: HTMLElement): { x: number; y: number; size: number } | null {
  let x = slot.offsetWidth / 2;
  let y = slot.offsetHeight / 2;
  for (let n: HTMLElement | null = slot; n !== frame; n = n.offsetParent as HTMLElement | null) {
    if (!n) return null;
    x += n.offsetLeft;
    y += n.offsetTop;
  }
  return { x, y, size: slot.offsetWidth };
}

export function OrbStage({ groupId, frame, children }: { groupId: string; frame: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [at, setAt] = useState<{ x: number; y: number; size: number } | null>(null);
  const place = useCallback<Place>((next) => {
    setSlot(next);
    return () => setSlot((now) => (now === next ? null : now));
  }, []);

  useLayoutEffect(() => {
    const room = frame.current;
    if (!slot || !room) return;
    const read = () => {
      const next = measure(slot, room);
      if (next) setAt((was) => (was && was.x === next.x && was.y === next.y && was.size === next.size ? was : next));
    };
    read();
    // Content that arrives above a slot moves it without resizing it.
    const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(read) : null;
    sizes?.observe(room);
    sizes?.observe(slot);
    const content = typeof MutationObserver === "function" ? new MutationObserver(read) : null;
    content?.observe(room, { childList: true, subtree: true, characterData: true });
    addEventListener("resize", read);
    return () => { sizes?.disconnect(); content?.disconnect(); removeEventListener("resize", read); };
  }, [slot, frame]);

  return (
    <Stage.Provider value={place}>
      {children}
      {at && <Traveller groupId={groupId} at={at} away={!slot} />}
    </Stage.Provider>
  );
}

function Traveller({ groupId, at, away }: { groupId: string; at: { x: number; y: number; size: number }; away: boolean }) {
  const look = useGroupLook(groupId);
  const still = useStill();
  const element = useRef<HTMLDivElement>(null);
  const carry = useRef<Carry | null>(null);
  const scale = at.size / BOX;
  // Drawn sharp enough for the larger of where it was and where it goes, until it has arrived.
  const [sharp, setSharp] = useState(scale);
  // Its first place is taken without travelling there.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (typeof requestAnimationFrame !== "function") return;
    const frame = requestAnimationFrame(() => setSettled(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => setSharp(scale), TRAVEL);
    return () => clearTimeout(timer);
  }, [scale]);
  useEffect(() => (settled && !still ? follow(element.current, carry, TRAVEL) : undefined), [at.x, at.y, at.size]);

  return (
    <div className="group-orb" ref={element} aria-hidden="true" data-away={away ? "" : undefined} data-settled={settled ? "" : undefined}
      style={{ transform: `translate(${at.x - BOX / 2}px, ${at.y - BOX / 2}px) scale(${scale})` }}>
      <Orb look={look} size={BOX} spin live zoom={Math.max(sharp, scale)} carry={carry} />
    </div>
  );
}
