/** Words and whole-atom sums for groups that hold USDC, XLM, both, or euros (EURC). No floats: every figure is rounded down. */
import { formatAtoms, grouped, parseDecimal, USDC_DECIMALS } from "./amount.ts";

export type Mode = "USDC_ONLY" | "XLM_ONLY" | "MIXED" | "EURC_ONLY";
export type Coin = "USDC" | "XLM" | "EURC";
/** The two coins of a two-coin group, in the vault's order. */
export const COINS: readonly Coin[] = ["USDC", "XLM"];
/** A vault has two coin slots: 0 holds the group's first coin (USDC, or EURC in a euro group), 1 holds XLM. */
export const slotOf = (coin: Coin): 0 | 1 => (coin === "XLM" ? 1 : 0);
export const coinAt = (mode: Mode, slot: number): Coin => (slot === 1 ? "XLM" : mode === "EURC_ONLY" ? "EURC" : "USDC");
export type Pair = [bigint, bigint];

/** The choices a new group is offered on screen. A euro group is not among them until its screen is approved. */
export const MODES: readonly Mode[] = ["USDC_ONLY", "XLM_ONLY", "MIXED", "EURC_ONLY"];
export const MODE_NAME: Record<Mode, string> = { USDC_ONLY: "USDC only", XLM_ONLY: "XLM only", MIXED: "USDC and XLM", EURC_ONLY: "EURC only (euros)" };
export const MODE_MEANING: Record<Mode, string> = {
  USDC_ONLY: "The group takes and holds USDC. XLM cannot be added. Everyone's share is counted in USDC.",
  XLM_ONLY: "The group takes and holds XLM. USDC cannot be added. The value of your share in dollars moves with the price of XLM.",
  MIXED: "The group holds both. Your share is a part of everything in it, not the coins you put in. Nothing is converted for you. Bring both when you start. Later, adding the other one alone needs a price, is limited, is off unless the group turns it on, and is for testing only.",
  EURC_ONLY: "The group takes and holds euros (EURC). No other coin can be added. Everyone's share is counted in EURC. Circle issues EURC. It can freeze it, but not take it back.",
};
export const FIXED_CHOICE = "You cannot change this later. To hold something else, start another group.";
export const NO_CONVERSION = "Nothing is converted. What you add stays as that coin in the group.";
export const coinsOf = (mode: Mode): readonly Coin[] => (mode === "MIXED" ? COINS : [mode === "XLM_ONLY" ? "XLM" : coinAt(mode, 0)]);
export const accepts = (mode: Mode, coin: Coin): boolean => coinsOf(mode).includes(coin);

export const coinAmount = (atoms: string | bigint, coin: Coin): string => `${grouped(atoms)} ${coin}`;
export const shareCount = (shares: string | bigint): string => grouped(shares);
/** The member's part of all shares, cut and never rounded up. */
export function partOf(shares: bigint, total: bigint): string {
  if (total <= 0n || shares <= 0n) return "0%";
  const hundredths = (shares * 10_000n) / total;
  return hundredths === 0n ? "less than 0.01%" : `${formatAtoms(hundredths, 2)}%`;
}

/** What is typed, as atoms. Null when it is not an exact amount above nothing with at most 7 decimals. */
export function typedAtoms(text: string): bigint | null {
  const value = parseDecimal(text, USDC_DECIMALS);
  return value !== null && value > 0n ? value : null;
}
export function amountProblem(text: string): string | null {
  if (!text.trim()) return null;
  if (parseDecimal(text, USDC_DECIMALS) === null) return "Use digits and a point, with at most 7 decimals.";
  return typedAtoms(text) === null ? "Enter more than nothing." : null;
}

export const claim = (holding: bigint, shares: bigint, total: bigint): bigint => (total > 0n ? (holding * shares) / total : 0n);
export const claims = (holdings: Pair, shares: bigint, total: bigint): Pair => [claim(holdings[0], shares, total), claim(holdings[1], shares, total)];

export interface Example {
  shares: bigint;
  part: string;
  /** What leaving at once would pay, from the holdings read now plus what is added. */
  back: Pair;
}
/**
 * "You add this, and leaving at once would pay you that". It shows that a share is a part of everything: `added` is what
 * would be taken from you and `shares` what the server's preview, checked on the ledger, would give for it.
 */
export function workedExample(holdings: Pair, total: bigint, added: Pair, shares: bigint): Example | null {
  if (shares <= 0n || total < 0n) return null;
  const after = total + shares;
  return { shares, part: partOf(shares, after), back: claims([holdings[0] + added[0], holdings[1] + added[1]], shares, after) };
}

export interface RatioQuote { shares: bigint; take: Pair }
/**
 * Adding in the group's own proportion, as the vault does it without a price: shares rounded down, coins taken rounded
 * up and never above the most offered. In an empty group of both coins the two amounts are taken as they are.
 */
export function ratioQuote(holdings: Pair, total: bigint, most: Pair): RatioQuote | null {
  if (most[0] < 0n || most[1] < 0n) return null;
  if (total === 0n) return most[0] > 0n && most[1] > 0n ? { shares: most[0], take: [most[0], most[1]] } : null;
  let shares: bigint | null = null;
  for (const i of [0, 1] as const) {
    if (holdings[i] <= 0n) continue;
    const offered = (most[i] * total) / holdings[i];
    if (shares === null || offered < shares) shares = offered;
  }
  if (shares === null || shares <= 0n) return null;
  const take = ([0, 1] as const).map((i) => (shares! * holdings[i] + total - 1n) / total) as Pair;
  return { shares, take };
}

/** The lowest number of shares to accept: what is shown, less at most `bps`. */
export const atLeast = (shares: bigint, bps = 50n): bigint => (shares * (10_000n - bps)) / 10_000n;
