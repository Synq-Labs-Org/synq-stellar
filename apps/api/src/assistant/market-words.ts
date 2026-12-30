/** How the cards of the real market write a date, a time, an amount and a change. Figures are cut, never rounded up. */

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const DAY_MS = 86_400_000;

/** "26 December 2026", UTC. */
export const dateWords = (at: Date): string => `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}`;
/** "26 December 2026, 11:56 UTC". */
export const timeWords = (at: Date): string => `${dateWords(at)}, ${at.toISOString().slice(11, 16)} UTC`;
/** Days since 1 January 1970 of a `YYYY-MM-DD`. */
export const dayNumber = (day: string): number => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
export const dayDate = (n: number | bigint): Date => new Date(Number(n) * DAY_MS);

/** Hundredths of a percent, without its sign: "0.03%", "60%", "46.19%". */
export function percentWords(bps: bigint): string {
  const size = bps < 0n ? -bps : bps;
  const part = String(size % 100n).padStart(2, "0").replace(/0+$/, "");
  return `${size / 100n}${part ? `.${part}` : ""}%`;
}

const whole = (atoms: bigint, decimals: number): [string, string] => {
  const digits = String(atoms).padStart(decimals + 1, "0");
  return [digits.slice(0, digits.length - decimals), digits.slice(digits.length - decimals)];
};

/** A price, cut to four places, or to four figures below one: "0.1176", "0.0001934", "1.0002". */
export function priceWords(value: bigint, decimals: number): string {
  const [units, part] = whole(value, decimals);
  const keep = units === "0" ? part.search(/[1-9]/) + 4 : 4;
  const cut = part.slice(0, keep).replace(/0+$/, "");
  return cut ? `${units}.${cut}` : units;
}

/** Money worked out, cut to two places. */
export function moneyWords(atoms: bigint): string {
  const [units, part] = whole(atoms, 7);
  return `${units}.${part.slice(0, 2)}`;
}
/** An amount somebody typed, whole: nothing of it is dropped. */
export function typedWords(atoms: bigint): string {
  const [units, part] = whole(atoms, 7);
  return `${units}.${part.replace(/0+$/, "").padEnd(2, "0")}`;
}
