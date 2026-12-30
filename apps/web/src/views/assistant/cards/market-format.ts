/**
 * Pure formatting and geometry helpers for the market cards (past prices, coin, unknown coin, mood).
 * Amounts stay in BigInt/string digits through `lib/amount.ts`; `Number()` is used only to place SVG points.
 */
import { formatAtoms, percent, USDC_DECIMALS } from "../../../lib/amount.ts";
import { ISSUER_STATES } from "../../../lib/assistant.ts";

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const DAY_MS = 86_400_000;
const STELLAR_ADDRESS = /(?:[A-Za-z0-9]{1,12}:)?[GC][A-Z2-7]{55}/g;
const MINUS = "\u2212";

const groupWhole = (whole: string): string => whole.replace(/\B(?=([0-9]{3})+$)/g, ",");

/** Exact amount from USDC atoms with thousands commas and at least 2 decimal places; nothing is dropped. */
export function formatExactAtoms(atoms: string, decimals = USDC_DECIMALS): string {
  const [whole = "0", fraction = ""] = formatAtoms(atoms, decimals).split(".");
  return `${groupWhole(whole)}.${fraction.padEnd(2, "0")}`;
}

/** Computed amount from USDC atoms, cut (never rounded up) to 2 decimal places, with thousands commas. */
export function formatCutAtoms(atoms: string, decimals = USDC_DECIMALS): string {
  const [whole = "0", fraction = ""] = formatAtoms(atoms, decimals).split(".");
  return `${groupWhole(whole)}.${fraction.slice(0, 2).padEnd(2, "0")}`;
}

/** Signed fall in hundredths of a percent (negative bps), using the app's own `percent` helper. */
export function formatFallBps(bps: number): string {
  if (bps < 0) return `${MINUS}${percent(-bps)}`;
  return percent(bps);
}

/** Short UTC date for a coin check: "25 Dec", or "25 Dec 2025" when the year differs from `referenceIso`. */
export function shortUtcDate(iso: string, referenceIso?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const day = date.getUTCDate();
  const month = MONTHS_SHORT[date.getUTCMonth()]!;
  const ref = referenceIso ? new Date(referenceIso) : null;
  const showYear = ref !== null && !Number.isNaN(ref.getTime()) && ref.getUTCFullYear() !== date.getUTCFullYear();
  return showYear ? `${day} ${month} ${date.getUTCFullYear()}` : `${day} ${month}`;
}

/** UTC `YYYY-MM-DD` plus an integer day offset. */
export function addUtcDays(fromDate: string, offsetDays: number): Date {
  const [y = 1970, m = 1, d = 1] = fromDate.split("-").map((part) => Number.parseInt(part, 10));
  return new Date(Date.UTC(y, m - 1, d) + offsetDays * DAY_MS);
}

/** Month and year label in UTC: "Nov 2025". */
export const monthYearUtc = (date: Date): string => `${MONTHS_SHORT[date.getUTCMonth()]!} ${date.getUTCFullYear()}`;

/** Day and short month in UTC: "31 May", or with year when `withYear` is true. */
export const dayMonthUtc = (date: Date, withYear = false): string =>
  withYear ? `${date.getUTCDate()} ${MONTHS_SHORT[date.getUTCMonth()]!} ${date.getUTCFullYear()}` : `${date.getUTCDate()} ${MONTHS_SHORT[date.getUTCMonth()]!}`;

/** Splits a sentence into plain text and whole Stellar addresses (never truncated). */
export type TextPart = { readonly kind: "text"; readonly value: string } | { readonly kind: "address"; readonly value: string };

export function splitAddresses(line: string): TextPart[] {
  const parts: TextPart[] = [];
  let cursor = 0;
  for (const match of line.matchAll(STELLAR_ADDRESS)) {
    const start = match.index ?? 0;
    if (start > cursor) parts.push({ kind: "text", value: line.slice(cursor, start) });
    parts.push({ kind: "address", value: match[0] });
    cursor = start + match[0].length;
  }
  if (cursor < line.length) parts.push({ kind: "text", value: line.slice(cursor) });
  return parts;
}

/** All issuer states except NONE and SAME are shown in amber ("look at this"). */
export const isIssuerWarning = (state: keyof typeof ISSUER_STATES): boolean => state !== "NONE" && state !== "SAME";

/** Splits "USD Coin (USDC)" so the trailing code can be quieter without changing textContent. */
export function splitCoinName(name: string, coin: string): { main: string; code: string | null } {
  const suffix = ` (${coin})`;
  if (name.endsWith(suffix)) return { main: name.slice(0, -suffix.length), code: suffix };
  return { main: name, code: null };
}

/** A `beside` warning that newer days are not included in the result. */
export const isLaterStretch = (line: string): boolean => line.includes("A later stretch");

/** Parses `MOOD` card's figure string into number and word, or null for "not known". */
export function parseMoodFigure(figure: string): { readonly value: string; readonly word: string } | null {
  const match = /^(\d{1,3}) of 100, "([^"]+)"$/.exec(figure);
  if (!match) return null;
  return { value: match[1]!, word: match[2]! };
}

/** Extracts the publisher name from a mood card's source line (e.g. "Alternative.me"). */
export function publisherOf(sourceWords: string): string {
  const split = sourceWords.search(/[,:]/);
  return (split > 0 ? sourceWords.slice(0, split) : sourceWords).trim();
}

export interface GutterLabel {
  readonly key: string;
  readonly text: string;
  /** Percentage from the top of the plot area (0..100). */
  readonly pct: number;
  readonly strong: boolean;
}

/** Separates vertical gutter labels in percent space so two values near each other never collide. */
export function placeGutterLabels(items: readonly GutterLabel[], minGapPct: number): (GutterLabel & { readonly topPct: number })[] {
  const sorted = [...items].sort((a, b) => a.pct - b.pct);
  const placed = sorted.map((item) => ({ ...item, topPct: Math.max(0, Math.min(100, item.pct)) }));
  for (let i = 1; i < placed.length; i++) {
    const prev = placed[i - 1]!;
    const curr = placed[i]!;
    if (curr.topPct - prev.topPct < minGapPct) {
      placed[i] = { ...curr, topPct: prev.topPct + minGapPct };
    }
  }
  // Pull back inside 0..100 if the last label got pushed past the bottom.
  const overflow = (placed[placed.length - 1]?.topPct ?? 0) - 100;
  if (overflow > 0) {
    for (let i = placed.length - 1; i >= 0; i--) {
      const nextTop = i === placed.length - 1 ? 100 : placed[i + 1]!.topPct - minGapPct;
      placed[i] = { ...placed[i]!, topPct: Math.max(0, Math.min(placed[i]!.topPct - overflow, nextTop)) };
    }
  }
  return placed;
}

export interface Segment {
  readonly d: string;
  readonly isFall: boolean;
  readonly isOneSource: boolean;
}

export interface LineGeometry {
  readonly segments: readonly Segment[];
  readonly refY: number;
  readonly startX: number;
  readonly endX: number;
  readonly highPoint: { readonly xPct: number; readonly yPct: number; readonly date: string; readonly fullDate: string } | null;
  readonly lowPoint: { readonly xPct: number; readonly yPct: number; readonly date: string; readonly fullDate: string } | null;
  readonly startDate: string;
  readonly endDate: string;
  readonly startLabelPct: number;
  readonly endLabelPct: number;
  readonly hasOneSource: boolean;
  readonly oneSourceLabel: { readonly xPct: number; readonly yPct: number } | null;
}

export interface GraphInput {
  readonly from: string;
  readonly points: readonly (readonly [number, number, 1 | 2])[];
  readonly fall: { readonly bps: number; readonly high: number; readonly low: number } | null;
}

/** Builds straight-line normalized geometry (0..1000) with scale ALWAYS starting at 0. */
export function buildLineGeometry(graph: GraphInput): LineGeometry {
  const { from, points, fall } = graph;
  const lastDay = Math.max(1, points[points.length - 1]![0]);
  let maxBps = 10_000;
  for (const [, bps] of points) {
    if (bps > maxBps) maxBps = bps;
  }
  // Always keep headroom above the highest point; floor is strictly 0.
  const yMax = Math.max(10_500, Math.ceil(maxBps * 1.06));
  const xOf = (day: number) => (day / lastDay) * 1000;
  const yOf = (bps: number) => 1000 - (bps / yMax) * 1000;

  // Group contiguous straight-line segments sharing the same (isFall, isOneSource) flags.
  const segments: Segment[] = [];
  let oneRunStart = -1;
  let bestOneRun: { start: number; end: number; span: number } | null = null;
  let hasOneSource = false;

  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const isFall = fall !== null && i >= fall.high && i < fall.low;
    const isOneSource = p0[2] === 1 || p1[2] === 1;
    if (isOneSource) {
      hasOneSource = true;
      if (oneRunStart === -1) oneRunStart = i;
      const span = points[i + 1]![0] - points[oneRunStart]![0];
      if (!bestOneRun || span > bestOneRun.span) bestOneRun = { start: oneRunStart, end: i + 1, span };
    } else {
      oneRunStart = -1;
    }

    const x0 = xOf(p0[0]).toFixed(2);
    const y0 = yOf(p0[1]).toFixed(2);
    const x1 = xOf(p1[0]).toFixed(2);
    const y1 = yOf(p1[1]).toFixed(2);
    const prev = segments[segments.length - 1];
    if (prev && prev.isFall === isFall && prev.isOneSource === isOneSource) {
      segments[segments.length - 1] = { ...prev, d: `${prev.d} L${x1},${y1}` };
    } else {
      segments.push({ d: `M${x0},${y0} L${x1},${y1}`, isFall, isOneSource });
    }
  }

  const startDt = addUtcDays(from, points[0]![0]);
  const endDt = addUtcDays(from, points[points.length - 1]![0]);
  const spansYears = startDt.getUTCFullYear() !== endDt.getUTCFullYear() && points[points.length - 1]![0] > 400;

  let highPoint: LineGeometry["highPoint"] = null;
  let lowPoint: LineGeometry["lowPoint"] = null;
  if (fall) {
    const hp = points[fall.high]!;
    const lp = points[fall.low]!;
    const hDt = addUtcDays(from, hp[0]);
    const lDt = addUtcDays(from, lp[0]);
    const showYear = spansYears && hDt.getUTCFullYear() !== lDt.getUTCFullYear() && points[fall.low]![0] - points[fall.high]![0] > 300;
    highPoint = {
      xPct: xOf(hp[0]) / 10,
      yPct: yOf(hp[1]) / 10,
      date: dayMonthUtc(hDt, showYear),
      fullDate: dayMonthUtc(hDt, true),
    };
    lowPoint = {
      xPct: xOf(lp[0]) / 10,
      yPct: yOf(lp[1]) / 10,
      date: dayMonthUtc(lDt, showYear),
      fullDate: dayMonthUtc(lDt, true),
    };
  }

  let oneSourceLabel: LineGeometry["oneSourceLabel"] = null;
  if (bestOneRun) {
    const midIdx = Math.floor((bestOneRun.start + bestOneRun.end) / 2);
    const leftP = points[bestOneRun.start]!;
    const rightP = points[bestOneRun.end]!;
    const midDay = (leftP[0] + rightP[0]) / 2;
    const midBps = points[midIdx]![1];
    oneSourceLabel = {
      xPct: Math.max(18, Math.min(82, xOf(midDay) / 10)),
      yPct: Math.max(12, Math.min(80, yOf(midBps) / 10)),
    };
  }

  const endBps = points[points.length - 1]![1];
  return {
    segments,
    refY: yOf(10_000),
    startX: 0,
    endX: xOf(points[points.length - 1]![0]),
    highPoint,
    lowPoint,
    startDate: monthYearUtc(startDt),
    endDate: dayMonthUtc(endDt, true),
    startLabelPct: yOf(10_000) / 10,
    endLabelPct: yOf(endBps) / 10,
    hasOneSource,
    oneSourceLabel,
  };
}
