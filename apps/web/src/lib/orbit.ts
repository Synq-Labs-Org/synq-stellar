/**
 * Where everything on a group's page goes, at rest and in orbit, from the real size of the page. Pure: no DOM, no React,
 * so that overlaps are checked by tests over many sizes. All numbers are CSS pixels in the page's own coordinates.
 */
import type { OrbLook } from "../ui/Orb.tsx";

/** The big orb's own size; at rest and in orbit it is only scaled. */
export const ORB = 272;
/** The most places drawn: above this, the largest five and one "N more". */
export const MAX_PLACES = 6;
/** The most proposed moves drawn as circles. Every one of them is also listed in words. */
export const MAX_PROPOSALS = 2;

export interface PageGeometry {
  narrow: boolean;
  width: number;
  height: number;
  header: number;
  /** The panel at the right, and the chat column beside it. */
  panel: number;
  column: number;
  /** The big orb at rest: its centre and scale. */
  rest: { x: number; y: number; scale: number };
  panelTop: number;
  composer: { width: number; height: number; dx: number };
  /** The bar of actions in orbit, and the tray of details above the message box. */
  bar: { top: number; height: number };
  tray: { top: number; height: number; width: number };
  /** What is left for the orbit. */
  stage: { top: number; height: number };
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export function pageGeometry(width: number, height: number, header: number, narrow: boolean): PageGeometry {
  const panel = narrow ? 0 : Math.round(clamp(width * 0.36, 260, 343));
  const column = width - panel;
  const scale = narrow ? 56 / ORB : clamp(Math.min((panel - 44) / ORB, (height - 330) / 560), 0.62, 1);
  const rest = narrow ? { x: 44, y: header + 36, scale } : { x: width - panel / 2, y: 56 + (ORB / 2) * scale, scale };
  const composerHeight = narrow ? 76 : 100;
  const composerWidth = narrow ? width - 24 : Math.min(680, column - 56);
  const composer = { width: composerWidth, height: composerHeight, dx: narrow ? 0 : width / 2 - column / 2 };
  // A short window gives the room to the places; the tray scrolls.
  const trayHeight = height >= 760 ? (narrow ? 170 : 208) : height >= 700 ? (narrow ? 112 : 118) : 76;
  // As wide as the message box, so the two line up.
  const trayWidth = composerWidth;
  const tray = { top: height - composerHeight - trayHeight, height: trayHeight, width: trayWidth };
  const bar = { top: narrow ? 10 : header + 8, height: 44 };
  const top = bar.top + bar.height + 10;
  return {
    narrow, width, height, header, panel, column, rest, panelTop: Math.round(56 + ORB * scale + 44), composer, bar, tray,
    stage: { top, height: Math.max(0, tray.top - 8 - top) },
  };
}

export interface OrbitItem {
  key: string;
  kind: "place" | "proposal";
  /** Its share of the largest, from 0 to 1; null when the amount is not known, which is never drawn as if it were. */
  size: number | null;
  name: string;
  figure: string;
  /** One more line under the name, such as the rate the server sent. */
  sub: string | null;
  developer: boolean;
}

export interface Placed {
  key: string;
  /** The orb's centre and diameter. */
  x: number;
  y: number;
  d: number;
  /** Whether the figure is written inside the orb; otherwise it is in the label. */
  inside: boolean;
  font: number;
  label: { x: number; y: number; w: number; h: number; align: "center" | "left" | "right" };
}

export interface OrbitLayout {
  center: { x: number; y: number };
  /** The big orb's diameter in orbit. */
  main: number;
  places: Placed[];
  rings: { rx: number; ry: number }[];
  /** The labels hold only a name and a figure; the rest of each is listed in words below. */
  compact: boolean;
  /** False when even the smallest drawing does not fit, which no supported size reaches. */
  fits: boolean;
}

const LINE = 17;
const DEVELOPER = "Developer-controlled liquidity";
/** A generous guess at the lines a text takes: a label is never given less room than it uses. */
const lines = (text: string, width: number, each: number, most: number): number =>
  Math.min(most, Math.max(1, Math.ceil((text.length * each) / Math.max(1, width - 6))));

/** The height a label needs at this width, assuming the figure is in it. */
export function labelHeight(item: OrbitItem, box: number, compact: boolean): number {
  // The black backing behind the words takes a little of each line.
  const width = box - 8;
  // A proposal keeps every word of "nothing has moved", however narrow.
  const proposal = item.kind === "proposal";
  const name = lines(item.name, width, 7.6, 2);
  const figure = lines(item.figure, width, 7.2, proposal ? 3 : 2);
  const sub = !compact && item.sub ? lines(item.sub, width, 6.6, 2) : 0;
  const developer = !compact && item.developer ? lines(DEVELOPER, width, 6.6, 3) : 0;
  return (name + figure + sub + developer) * LINE + 2;
}

const DMIN = 44;
const PROPOSAL = 52;
const GAP = 16;
const BETWEEN = 10;
const UNDER = 6;
const BESIDE = 8;

interface Option { d: number; cols: number; style: "below" | "beside"; labelWidth: number; rowHeight: number; colWidth: number }

/** The largest orb one side can hold, over one or two columns, with labels under the orbs or beside them. */
function sideOption(items: readonly OrbitItem[], width: number, height: number, compact: boolean, dmax: number, narrow: boolean): Option {
  let best: Option = { d: 0, cols: 1, style: "below", labelWidth: Math.min(width, 190), rowHeight: height, colWidth: width };
  const most = narrow ? Math.min(items.length, width >= 340 ? 4 : 3) : items.length > 1 ? 2 : 1;
  for (let cols = 1; cols <= Math.max(1, most); cols++) {
    const colWidth = (width - (cols - 1) * (narrow ? 8 : GAP)) / cols;
    const rows = Math.ceil(items.length / cols) || 1;
    const rowHeight = (height - (rows - 1) * BETWEEN) / rows;
    const under = Math.min(colWidth, 180);
    if (under >= (narrow ? 72 : 96)) {
      const tallest = Math.max(0, ...items.map((i) => labelHeight(i, under, compact)));
      const d = Math.floor(Math.min(dmax, colWidth, rowHeight - UNDER - tallest));
      // Labels under the orbs read best, so a tie goes to them.
      if (d > best.d) best = { d, cols, style: "below", labelWidth: under, rowHeight, colWidth };
    }
    if (narrow) continue;
    // Beside only where that makes the orbs much larger.
    const enough = Math.max(DMIN - 1, best.style === "below" ? best.d * 1.3 : best.d);
    for (let d = Math.floor(Math.min(dmax, rowHeight)); d > enough; d -= 2) {
      const beside = Math.min(170, colWidth - d - BESIDE);
      if (beside < 100 || items.some((i) => labelHeight(i, beside, compact) > rowHeight)) continue;
      best = { d, cols, style: "beside", labelWidth: beside, rowHeight, colWidth };
      break;
    }
  }
  return best;
}

/** Area grows with the amount, between a readable smallest and the largest that fits. */
const diameter = (item: OrbitItem, max: number): number => {
  if (item.kind === "proposal") return Math.min(PROPOSAL, max);
  const min = Math.min(68, max);
  if (item.size === null) return min;
  return Math.round(Math.sqrt(min * min + (max * max - min * min) * clamp(item.size, 0, 1)));
};

function placed(item: OrbitItem, option: Option, x: number, y: number, side: "left" | "right" | "middle", compact: boolean): Placed {
  const d = diameter(item, Math.max(option.d, DMIN));
  const chars = Math.max(1, item.figure.length);
  const font = Math.floor(Math.min(30, d * 0.19, (d * 0.84) / (chars * 0.56)));
  const inside = item.kind === "place" && d >= 80 && font >= 13;
  const height = labelHeight(item, option.labelWidth, compact);
  const w = option.labelWidth;
  const label = option.style === "below" || side === "middle"
    ? { x: x - w / 2, y: y + d / 2 + UNDER, w, h: height, align: "center" as const }
    : side === "left"
      ? { x: x - d / 2 - BESIDE - w, y: y - height / 2, w, h: height, align: "right" as const }
      : { x: x + d / 2 + BESIDE, y: y - height / 2, w, h: height, align: "left" as const };
  return { key: item.key, x, y, d, inside, font, label };
}

/** Wide pages: a column of places (or two) at each side of the big orb, leaning along the rings. */
function sides(items: readonly OrbitItem[], width: number, top: number, height: number, compact: boolean): OrbitLayout {
  // Where room is short the big orb gives some of it up.
  const main = Math.round(clamp(Math.min(245, height * 0.8, width * (compact ? 0.24 : 0.34)), 140, 245));
  const cx = width / 2;
  const cy = top + height / 2;
  const region = (width - main) / 2 - GAP - 8;
  // The first left, the next two right, then two left: with three it is one large at the left and two at the right.
  const left: OrbitItem[] = [];
  const right: OrbitItem[] = [];
  items.filter((i) => i.kind === "place").forEach((item, i) => (i % 4 === 0 || i % 4 === 3 ? left : right).push(item));
  for (const item of items.filter((i) => i.kind === "proposal")) (left.length <= right.length ? left : right).push(item);
  const options = [left, right].map((list) => sideOption(list, region, height, compact, 176, false));
  const dmax = Math.min(...[left, right].flatMap((list, i) => (list.length ? [options[i]!.d] : [])), 176);
  const places: Placed[] = [];
  [left, right].forEach((list, s) => {
    const option = { ...options[s]!, d: Math.max(dmax, DMIN) };
    const dir = s === 0 ? -1 : 1;
    const rows = Math.ceil(list.length / option.cols) || 1;
    const step = height / rows;
    list.forEach((item, i) => {
      const row = Math.floor(i / option.cols);
      const col = i % option.cols;
      const d = diameter(item, option.d);
      const cell = option.style === "below" ? Math.max(d, option.labelWidth) : d + BESIDE + option.labelWidth;
      const tall = option.style === "below" ? d + UNDER + labelHeight(item, option.labelWidth, compact) : Math.max(d, labelHeight(item, option.labelWidth, compact));
      const rowMiddle = top + step * (row + 0.5);
      // How far from the middle of the page the cell sits: along the ring with one column, side by side with two.
      const nearest = main / 2 + GAP + cell / 2;
      const farthest = width / 2 - 8 - cell / 2;
      const lean = (rowMiddle - cy) / (height / 2);
      const along = option.cols === 1
        ? clamp((width / 2) * 0.72 * Math.sqrt(Math.max(0, 1 - 0.5 * lean * lean)) + (row % 2 ? -12 : 12), nearest, Math.max(nearest, farthest))
        : main / 2 + GAP + col * (option.colWidth + GAP) + option.colWidth / 2;
      const middle = cx + dir * along;
      const y = option.style === "below" ? rowMiddle - tall / 2 + d / 2 : rowMiddle;
      // Beside: the orb is the inner end of the cell, its label the outer.
      const x = option.style === "below" ? middle : middle - dir * (cell / 2 - d / 2);
      places.push(placed(item, option, x, y, dir < 0 ? "left" : "right", compact));
    });
  });
  const rx = width / 2 - 4;
  const ry = height / 2 - 2;
  return {
    center: { x: cx, y: cy }, main, places, compact,
    rings: [{ rx: Math.min(main * 1.15, rx), ry: Math.min(main * 0.46, ry) }, { rx: Math.min(main * 1.65, rx), ry: Math.min(main * 0.86, ry) }],
    fits: [left, right].every((list, i) => list.length === 0 || options[i]!.d >= DMIN),
  };
}

/** A phone: rows of places above and below the big orb. */
function rows(items: readonly OrbitItem[], width: number, top: number, height: number, compact: boolean): OrbitLayout {
  const main = Math.round(clamp(Math.min(width * 0.52, height * (compact ? 0.28 : 0.36)), 104, 200));
  const cx = width / 2;
  const cy = top + height / 2;
  const half = (height - main) / 2 - BETWEEN;
  const above = items.filter((_, i) => i % 2 === 1);
  const below = items.filter((_, i) => i % 2 === 0);
  const room = width - 16;
  const options = [above, below].map((list) => sideOption(list, room, half, compact, 108, true));
  const dmax = Math.min(...[above, below].flatMap((list, i) => (list.length ? [options[i]!.d] : [])), 108);
  const places: Placed[] = [];
  [above, below].forEach((list, s) => {
    const option = { ...options[s]!, d: Math.max(dmax, DMIN) };
    const from = s === 0 ? top : cy + main / 2 + BETWEEN;
    const count = Math.ceil(list.length / option.cols) || 1;
    const step = half / count;
    list.forEach((item, i) => {
      const row = Math.floor(i / option.cols);
      const inRow = Math.min(option.cols, list.length - row * option.cols);
      const col = i % option.cols;
      const x = cx + (col - (inRow - 1) / 2) * (option.colWidth + 8);
      const d = diameter(item, option.d);
      const tall = d + UNDER + labelHeight(item, option.labelWidth, compact);
      places.push(placed(item, option, x, from + step * (row + 0.5) - tall / 2 + d / 2, "middle", compact));
    });
  });
  return {
    center: { x: cx, y: cy }, main, places, compact,
    rings: [{ rx: width * 0.36, ry: Math.min(main * 0.7, height / 2) }, { rx: width * 0.48, ry: Math.min(main * 1.15, height / 2) }],
    fits: [above, below].every((list, i) => list.length === 0 || options[i]!.d >= DMIN),
  };
}

export function layoutOrbit(items: readonly OrbitItem[], geometry: PageGeometry): OrbitLayout {
  const { width, stage } = geometry;
  const draw = width < 560 ? rows : sides;
  const full = draw(items, width, stage.top, stage.height, false);
  const proposals = new Set(items.filter((i) => i.kind === "proposal").map((i) => i.key));
  // Full labels are kept unless they would squeeze the orbs to where a figure no longer reads.
  if (full.fits && full.places.every((p) => proposals.has(p.key) || p.d >= 56)) return full;
  const small = draw(items, width, stage.top, stage.height, true);
  return small.fits || !full.fits ? small : full;
}

export interface Held { key: string; atoms: bigint | null }

/** The places to draw: all of them up to six, else the five largest and the rest as one. Their order is kept. */
export function choosePlaces<T extends Held>(places: readonly T[]): { shown: T[]; rest: T[]; restAtoms: bigint | null } {
  if (places.length <= MAX_PLACES) return { shown: [...places], rest: [], restAtoms: 0n };
  const bySize = [...places].sort((a, b) => (a.atoms === b.atoms ? 0 : a.atoms === null ? 1 : b.atoms === null ? -1 : a.atoms > b.atoms ? -1 : 1));
  const top = new Set(bySize.slice(0, MAX_PLACES - 1).map((p) => p.key));
  const rest = places.filter((p) => !top.has(p.key));
  return {
    shown: places.filter((p) => top.has(p.key)), rest,
    restAtoms: rest.some((p) => p.atoms === null) ? null : rest.reduce((sum, p) => sum + p.atoms!, 0n),
  };
}

/** Each amount as a part of the largest, for sizing only; null stays null. */
export function sizes(amounts: readonly (bigint | null)[]): (number | null)[] {
  const largest = amounts.reduce<bigint>((max, a) => (a !== null && a > max ? a : max), 0n);
  return amounts.map((a) => (a === null ? null : largest === 0n ? 0 : Number((a * 1000n) / largest) / 1000));
}

const OTHER_LOOKS: readonly OrbLook[] = ["violet", "abyss", "sea", "ember", "halo"];
/**
 * Idle cash is silver. The others take a look each by the order of their keys, so a place keeps its colour, and never
 * the group's own while another is left.
 */
export function placeLooks(keys: readonly string[], idle: (key: string) => boolean, own?: OrbLook): Map<string, OrbLook> {
  const looks = OTHER_LOOKS.filter((look) => look !== own);
  const others = keys.filter((k) => !idle(k)).sort();
  return new Map(keys.map((k) => [k, idle(k) ? "silver" : looks[others.indexOf(k) % looks.length]!]));
}
