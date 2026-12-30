/**
 * Where each contact's star is. Pure arithmetic, so that it can be tested: a star's direction comes from the person's id
 * and it keeps the place it was first given, so that nobody moves because someone else arrived, left or wrote.
 */

/** How many stars are named at rest; a contact past these is a faint star, still a button and still in the list. */
export const RINGS = [{ radius: 0.38, places: 10 }, { radius: 0.56, places: 16 }, { radius: 0.74, places: 22 }, { radius: 0.92, places: 28 }] as const;

interface Slot { ring: number; angle: number }
export const SLOTS: readonly Slot[] = RINGS.flatMap(({ places }, ring) =>
  Array.from({ length: places }, (_, i) => ({ ring, angle: ((i + 0.5 + ring * 0.31) / places) * Math.PI * 2 - Math.PI })));

export function hash(text: string): number {
  let h = 0x811c9dc5;
  for (const c of text) h = Math.imul(h ^ c.codePointAt(0)!, 0x01000193) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  return (h ^ (h >>> 13)) >>> 0;
}
/** A number from 0 up to 1 that is always the same for this text. */
export const fraction = (text: string): number => hash(text) / 0x1_0000_0000;

const turn = (a: number, b: number): number => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

export interface Placeable { id: string; since?: string | null | undefined }

/**
 * A slot for each contact, or null when every slot is taken. `remembered` holds what was given before and is kept.
 * The rest choose in the order they became contacts, so a new one only ever takes a free place. Each prefers the
 * direction its id gives, and one of the inner three rings.
 */
export function placeContacts(contacts: readonly Placeable[], remembered: Readonly<Record<string, number>> = {}): Map<string, number | null> {
  const given = new Map<string, number | null>();
  const taken = new Set<number>();
  const order = [...contacts].sort((a, b) => (a.since ?? "").localeCompare(b.since ?? "") || a.id.localeCompare(b.id));
  for (const { id } of order) {
    const slot = Object.hasOwn(remembered, id) ? remembered[id]! : -1;
    if (slot >= 0 && slot < SLOTS.length && !taken.has(slot)) { given.set(id, slot); taken.add(slot); }
  }
  for (const { id } of order) {
    if (given.has(id)) continue;
    const angle = fraction(id) * Math.PI * 2 - Math.PI;
    const chance = fraction(`ring:${id}`);
    const ring = chance < 0.4 ? 0 : chance < 0.75 ? 1 : 2;
    let best: number | null = null;
    let cost = Infinity;
    SLOTS.forEach((slot, i) => {
      if (taken.has(i)) return;
      const c = turn(slot.angle, angle) / 0.5 + Math.abs(slot.ring - ring);
      if (c < cost) { cost = c; best = i; }
    });
    given.set(id, best);
    if (best !== null) taken.add(best);
  }
  return given;
}

/** The part of the sky the stars keep to: a middle and the two half-widths of an ellipse. */
export interface Field { width: number; height: number; cx: number; cy: number; rx: number; ry: number; phone: boolean }

export function fieldOf(width: number, height: number): Field {
  const phone = width < 700;
  // Room for the header above and the card of what waits below.
  const top = phone ? 8 : 96;
  const bottom = phone ? 150 : 118;
  const cy = (top + height - bottom) / 2;
  return {
    width, height, phone, cx: width / 2, cy,
    rx: Math.max(120, Math.min(width / 2 - (phone ? 20 : 66), 560)),
    ry: Math.max(130, Math.min((height - top - bottom) / 2 + (phone ? 6 : 10), 380)),
  };
}

/**
 * How long ago each was talked with, 0 for the latest to 1: by order, so that one very old chat does not crowd the rest.
 * Those never talked with are 1.
 */
export function recencies(last: readonly { id: string; lastAt: string | null | undefined }[]): Map<string, number> {
  const talked = last.filter((p) => p.lastAt).sort((a, b) => b.lastAt!.localeCompare(a.lastAt!) || a.id.localeCompare(b.id));
  const many = Math.max(1, last.length - 1);
  const rank = new Map(talked.map((p, i) => [p.id, i / many]));
  return new Map(last.map((p) => [p.id, rank.get(p.id) ?? 1]));
}

/** The point on screen. Recency moves a star only a little along its own direction: nearer the middle when recent. */
export function starPoint(field: Field, id: string, slot: number | null, recency: number): { x: number; y: number } {
  const at = slot === null
    ? { angle: fraction(id) * Math.PI * 2 - Math.PI, radius: 0.3 + 0.72 * fraction(`far:${id}`) }
    : { angle: SLOTS[slot]!.angle, radius: RINGS[SLOTS[slot]!.ring]!.radius + (recency - 0.5) * 0.06 + (fraction(`lean:${id}`) - 0.5) * 0.04 };
  return { x: field.cx + Math.cos(at.angle) * at.radius * field.rx, y: field.cy + Math.sin(at.angle) * at.radius * field.ry };
}

export type Box = readonly [left: number, top: number, right: number, bottom: number];
export const overlaps = (a: Box, b: Box): boolean => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];

export interface Named { key: string; x: number; y: number; width: number; priority: number; force?: boolean; gap?: number; was?: number }
/** Where a name sits from its star: below, right, left, above. */
export const sideOffset = (side: number, width: number, gap = 13): readonly [number, number] =>
  ([[-width / 2, gap - 3], [gap - 2, -10], [-width - gap + 2, -10], [-width / 2, -gap - 17]] as const)[side]!;

/**
 * Gives each name a free side of its star, the more important first; -1 is no room, and the name waits for a touch.
 * `blocks` is what names may not cover.
 */
export function placeNames(items: readonly Named[], blocks: readonly Box[], width: number, height: number): Map<string, number> {
  const used: Box[] = [...blocks, ...items.map((i): Box => [i.x - 7, i.y - 7, i.x + 7, i.y + 7])];
  const sides = new Map<string, number>();
  for (const item of [...items].sort((a, b) => b.priority - a.priority)) {
    const order = item.was !== undefined && item.was >= 0 ? [item.was, 0, 1, 2, 3] : [0, 1, 2, 3];
    let pick = -1;
    for (const side of order) {
      const [dx, dy] = sideOffset(side, item.width, item.gap);
      const box: Box = [item.x + dx, item.y + dy, item.x + dx + item.width, item.y + dy + 20];
      if (box[0] < 2 || box[2] > width - 2 || box[1] < 2 || box[3] > height - 2) continue;
      if (!used.some((other) => overlaps(box, other))) { pick = side; used.push(box); break; }
    }
    if (pick < 0 && item.force) pick = Math.max(0, item.was ?? 0);
    sides.set(item.key, pick);
  }
  return sides;
}
