/**
 * Pure helpers for the Orbit options card. All money display uses the app's exact whole-atom helpers;
 * BigInt is used for comparisons and sums, and Number() is used strictly to turn a scaled share into pixel geometry.
 */
import { grouped, percent } from "../../../lib/amount.ts";
import type { CardOf } from "../../../lib/assistant.ts";

export type OptionItem = CardOf<"OPTIONS">["body"]["options"][number];
export type OptionCoin = CardOf<"OPTIONS">["body"]["coin"];
export type OptionFigures = OptionItem["figures"];

export const NOT_KNOWN = "Not known";
/** Match `ui/Orb.tsx`: the living/static orb canvas is 1.25× the visible glass sphere diameter. */
export const ORB_BOX_RATIO = 1.25;
/** Scale used when converting BigInt money ratios to a [0, 1] fraction for circle area only. */
const SHARE_SCALE = 1_000_000n;

/** Exact decimal text from atoms (e.g. `12,480,000.5512345`), or `"Not known"` for null. */
export const formatOptionAmount = (atoms: string | null): string =>
  atoms === null ? NOT_KNOWN : grouped(atoms);

/** Exact percent text from basis points (e.g. `40%`), or `"Not known"` for null. */
export const formatOptionPercent = (bps: number | null): string =>
  bps === null ? NOT_KNOWN : percent(bps);

export const parseAtoms = (atoms: string | null): bigint | null =>
  atoms === null ? null : BigInt(atoms);

export const mayLendAtoms = (option: OptionItem): bigint | null =>
  parseAtoms(option.figures.mayLend);

/** True when any figure needed to draw the proportional orbs is missing. */
export const hasUnknownOrbFigures = (figures: OptionFigures): boolean =>
  figures.cash === null || figures.lent === null;

/** True when a step/asked option's `atRisk` exceeds what it lends (the pool cannot give it all back). */
export function isStuckStep(option: OptionItem): boolean {
  if (option.kind === "NOW") return false;
  const lent = parseAtoms(option.figures.lent);
  const atRisk = parseAtoms(option.figures.atRisk);
  return lent !== null && atRisk !== null && atRisk > lent;
}

/** Total atoms held in the option's figures (`cash + lent`), or null if either is unknown. */
export function totalOptionAtoms(figures: OptionFigures): bigint | null {
  const cash = parseAtoms(figures.cash);
  const lent = parseAtoms(figures.lent);
  return cash === null || lent === null ? null : cash + lent;
}

/**
 * Share of `part / total` as a [0, 1] number solely for pixel radius calculation.
 * Never used to display money. Returns null when either figure is unknown or total is 0.
 */
export function shareForGeometry(part: bigint | null, total: bigint | null): number | null {
  if (part === null || total === null || total <= 0n) return null;
  const scaled = (part * SHARE_SCALE) / total;
  const clamped = scaled < 0n ? 0n : scaled > SHARE_SCALE ? SHARE_SCALE : scaled;
  return Number(clamped) / Number(SHARE_SCALE);
}

/** Radius where circle area (not width) represents the share: `r = r0 * sqrt(share)`. */
export function orbRadius(share: number, baseRadius: number): number {
  if (share <= 0) return 0;
  return baseRadius * Math.sqrt(Math.min(1, share));
}

/** Font size that fits neatly inside an orb while never dropping under 13 px. */
export function inOrbFontSize(radius: number, text: string, minPx = 13): number {
  const maxByRadius = radius * 0.46;
  const maxByLength = (radius * 2.9) / Math.max(text.length, 3);
  return Math.max(minPx, Math.min(maxByRadius, maxByLength));
}

/** Whether the formatted amount fits comfortably inside a circle of `radius` at >= 13 px. */
export function fitsInOrb(radius: number, text: string): boolean {
  if (radius < 26) return false;
  // Rough width of tabular Geist light digits at 13 px is ~7.8 px per char.
  return text.length * 7.8 <= radius * 1.38;
}

/**
 * Copy under the pool station. Never says "Lent" for a choice nobody has signed yet. The one reviewed pool is Blend's;
 * without options to choose from (`reviewed` false) money may lie in another pool, or there may be none.
 */
export function poolCopy(option: OptionItem, reviewed: boolean): { title: string; sub: string; atRisk: boolean } {
  const lent = parseAtoms(option.figures.lent);
  if (lent === null) {
    return { title: reviewed ? "Blend pool" : "Lending pool", sub: NOT_KNOWN, atRisk: false };
  }
  if (lent === 0n) {
    return { title: reviewed ? "Blend pool" : "Lending pool", sub: "nothing lent", atRisk: false };
  }
  if (option.kind === "NOW") {
    return { title: reviewed ? "In Blend pool" : "Lent out", sub: "could be lost or stuck", atRisk: true };
  }
  return { title: "Would go to Blend pool", sub: "could be lost or stuck", atRisk: true };
}

/** Plain-language label under an option column in the radio group. */
export function optionShortTag(option: OptionItem): { primary: string; rulesLabel: string | null; morePower: boolean } {
  if (option.kind === "NOW") {
    return { primary: "Leave it as it is", rulesLabel: null, morePower: false };
  }
  return {
    primary: option.asked ? `${option.asked.by} asked` : "",
    rulesLabel: option.rules === "MORE_POWER" ? "More power" : "New rules",
    morePower: option.rules === "MORE_POWER",
  };
}

/** True when any option's displayed risk or cash figure is wide enough to need a stacked narrow layout. */
export function hasLongOptionAmounts(options: readonly OptionItem[]): boolean {
  return options.some((o) => formatOptionAmount(o.figures.atRisk).length > 6);
}

/** Concise aria-live announcement matching what the picture shows. */
export function spokenSummary(option: OptionItem, coin: OptionCoin): string {
  const cashPct = formatOptionPercent(option.figures.cashBps);
  const atRisk = formatOptionAmount(option.figures.atRisk);
  const lent = parseAtoms(option.figures.lent);
  const mayLend = mayLendAtoms(option);
  if (option.figures.cash === null || lent === null) {
    return `${option.name}. ${NOT_KNOWN}.`;
  }
  if (option.kind === "NOW") {
    if (mayLend !== null && mayLend > 0n) {
      return `Leave it as it is. Today's rules let the agent lend ${grouped(mayLend)} ${coin}. Lost or stuck, up to ${atRisk} ${coin}.`;
    }
    if (lent > 0n) {
      return `Leave it as it is. Lost or stuck, up to ${atRisk} ${coin}.`;
    }
    return "Leave it as it is. Nothing is lent.";
  }
  const power = option.rules === "MORE_POWER" ? " More power for the agent than today's rules." : "";
  const move = lent > 0n ? "Would go to Blend pool." : "Nothing would go to Blend pool.";
  return `${cashPct} in cash. ${move} Lost or stuck, up to ${atRisk} ${coin}.${power}`;
}

/** Extract the groupId from `#/g/<groupId>/...` if the caller did not pass it as a prop. */
export function groupIdFromHash(hash: string): string | null {
  const match = /^#\/g\/([^/?#]+)/.exec(hash);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}
