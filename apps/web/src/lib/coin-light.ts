/**
 * How a chosen coin gets into the new group's orb: it melts into a short streak of light, flows along a curve round the
 * words and forms again inside the glass. One smooth line from its card (0) to the orb (1) that can turn back at any
 * point. Nothing overshoots. Plain figures only; views/new-group/Coins.tsx draws them.
 */
export interface Flight {
  /** Time travelled, 0 to 1; where the coin is drawn follows it; seconds still to wait before setting off. */
  u: number; p: number; hold: number; on: boolean;
}
export interface Point { readonly x: number; readonly y: number }

const SECONDS = 1.15;
/** Going back is quicker than coming. */
const BACK = 1.5;
export const MOTES = 16;

const clamp = (v: number): number => Math.max(0, Math.min(1, v));
/** 0 before `a`, 1 after `b`, smooth between. */
const ramp = (a: number, b: number, v: number): number => { const t = clamp((v - a) / (b - a)); return t * t * (3 - 2 * t); };
const ease = (u: number): number => u * u * u * (u * (u * 6 - 15) + 10);

export const resting = (on: boolean): Flight => ({ u: on ? 1 : 0, p: on ? 1 : 0, hold: 0, on });

/** Chosen or given up. A coin of a pair waits a moment only when it starts from its card. */
export function aim(flight: Flight, on: boolean, wait: number): Flight {
  if (on === flight.on) return flight;
  return { ...flight, on, hold: on && flight.u === 0 ? wait : 0 };
}

export function advance(flight: Flight, dt: number): Flight {
  if (flight.hold > 0) return { ...flight, hold: Math.max(0, flight.hold - dt) };
  const u = clamp(flight.u + (flight.on ? dt : -dt * BACK) / SECONDS);
  const goal = ease(u);
  // Where it is drawn follows, so that turning round has no corner in it.
  const p = flight.p + (goal - flight.p) * (1 - Math.exp(-dt * 22));
  return { ...flight, u, p: Math.abs(goal - p) < 0.0005 ? goal : p };
}

export const settled = ({ u, p, hold, on }: Flight): boolean => hold === 0 && u === (on ? 1 : 0) && p === u;

/** Where the coin itself is: gone from its card early, back inside the orb late, and only light between. */
export function coinAt(p: number, home: Point, orb: Point): { x: number; y: number; scale: number; opacity: number; blur: number } {
  if (p > 0.5) {
    const into = ramp(0.7, 1, p);
    return { ...orb, scale: 0.62 + 0.38 * into, opacity: into, blur: 7 * (1 - into) };
  }
  const out = ramp(0, 0.22, p);
  return { ...home, scale: 1 - 0.62 * out, opacity: 1 - ramp(0.06, 0.22, p), blur: 5 * out };
}

/** The streak: each mote a little further back along the same curve, gathering again at the end. */
export function moteAt(i: number, p: number, home: Point, bend: Point, orb: Point): Point & { scale: number; opacity: number } {
  const k = clamp((p - 0.1) / 0.68 - i * 0.017 * Math.sin(Math.PI * clamp((p - 0.08) / 0.74)));
  const j = 1 - k;
  const fade = 1 - i / MOTES;
  const show = clamp((p - 0.05) / 0.1) * clamp((0.93 - p) / 0.16);
  return {
    x: j * j * home.x + 2 * j * k * bend.x + k * k * orb.x,
    y: j * j * home.y + 2 * j * k * bend.y + k * k * orb.y,
    scale: (0.35 + 0.65 * fade) * (1 + 1.2 * Math.max(0, p - 0.7)),
    opacity: show * fade * fade,
  };
}

/** How much the orb's glow swells as the light arrives, 0 to 1. */
export const swell = (p: number): number => (p > 0 && p < 1 ? Math.sin(Math.PI * clamp((p - 0.55) / 0.45)) : 0);
