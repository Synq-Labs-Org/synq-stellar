/** "26 December 2026", by the same clock the cards are written with. */
export const dateOnly = (at: string): string =>
  new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
