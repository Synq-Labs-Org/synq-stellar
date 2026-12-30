/**
 * Where people stand around the orb, from the size of the page. Up to six places; more members than that are those who
 * could not, the reader, then whoever is first, and one place that opens the whole list. Pure.
 */
import type { PageGeometry } from "../../lib/orbit.ts";
import type { Person } from "./model.ts";

export const SEATS = 6;

export interface ExitLayout {
  width: number;
  height: number;
  /** The big orb's centre and diameter. */
  center: { x: number; y: number };
  main: number;
  /** A person's half width. */
  r: number;
  rx: number;
  ry: number;
  /** Where the words under the orbit begin. */
  say: number;
}

export interface Seat {
  x: number;
  y: number;
  /** Whether the name stands to the right of the face, as it does above and below the orb. */
  beside: boolean;
  /** The width the name has. */
  room: number;
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export function exitLayout({ width, height, header, narrow }: Pick<PageGeometry, "width" | "height" | "header" | "narrow">): ExitLayout {
  const r = narrow ? 24 : 30;
  const top = narrow ? 56 : header + 30;
  const said = narrow ? 196 : 208;
  const area = Math.max(0, height - said - top);
  const ry = clamp((area - 2 * r) / 2, 96, narrow ? 200 : 230);
  const rx = narrow ? width / 2 - 52 : clamp(width / 2 - 110, 200, 320);
  const main = Math.round(clamp(2 * (ry - r - 18), 88, narrow ? 148 : 220));
  const center = { x: width / 2, y: Math.round(top + r + ry) };
  return { width, height, center, main, r, rx, ry, say: Math.round(center.y + ry + r + (narrow ? 14 : 22)) };
}

/** `count` seats, the first below the orb and the others clockwise from it. */
export function seats(count: number, layout: ExitLayout): Seat[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = Math.PI / 2 + (i * 2 * Math.PI) / count;
    const x = Math.round(layout.center.x + layout.rx * Math.cos(angle));
    const y = Math.round(layout.center.y + layout.ry * Math.sin(angle));
    const beside = Math.abs(Math.cos(angle)) < 0.2;
    const room = beside ? Math.min(190, layout.width - x - layout.r - 14) : Math.min(120, 2 * Math.min(x, layout.width - x) - 4);
    return { x, y, beside, room };
  });
}

const FIRST: Record<Person["kind"], number> = { cant: 0, unknown: 1, old: 2, checking: 2, could: 2, empty: 3 };

/** Who has a place of their own, and who is gathered. With six or fewer nobody is gathered. */
export function crowd(people: readonly Person[]): { shown: Person[]; rest: Person[] } {
  if (people.length <= SEATS) return { shown: [...people], rest: [] };
  const chosen = new Set([...people].sort((a, b) => Number(b.me) - Number(a.me) || FIRST[a.kind] - FIRST[b.kind]).slice(0, SEATS - 1));
  return { shown: [...chosen], rest: people.filter((p) => !chosen.has(p)) };
}
