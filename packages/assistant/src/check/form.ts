/**
 * The closed form of the model's own sentence. It says what a printed figure is, and nothing else: how Sync works, what
 * it does now and that something is absent are said only by sentences of ours (shapes/lines.ts). What somebody wrote is
 * said as theirs and is not judged here.
 */
import type { Fact } from "../shapes/index.ts";
import { claimsDone, saysNumber } from "./claims.ts";

const set = (words: string): ReadonlySet<string> => new Set(words.split(" "));
const words = (lower: string): string[] => lower.match(/[a-z]+(['’][a-z]+)*/g) ?? [];

/** Every word a sentence beside a figure may hold. What was done is judged against the figure's kind in claims.ts. */
const BESIDE_A_FIGURE = set(
  "slotvalue a an the of for by to in on at as is are was be been has have not there here that this these it its " +
  "and or but if with about than more less where what under beside above below together " +
  "group member members you your their one " +
  "cash money share balance debt value amount estimate figure figures price rate pool free held aside lent lending out worked " +
  "payment deposit withdrawal withdrawals withdrawn request invoice agent move rent bill " +
  "asked message chat names boiler " +
  "rule rules new proposed signed force set paused signature " +
  "record records show shows shown says stands read last question wrote " +
  "holds hold owes paid sent landed right now still open waits waiting needs cannot would get leave works",
);

/** The same list for the instructions, without those that need a record of their own. */
export const FIGURE_WORDS: readonly string[] = [...BESIDE_A_FIGURE].filter((w) =>
  !["slotvalue", "wrote", "asked", "says", "for", "on", "not", "cannot", "has", "have", "owes"].includes(w) && !saysNumber(w, w) && !claimsDone(w, [], { slots: new Set(), people: [] }, false));

/** "Not" is said only of what is not finished, not known or not in force, never of a figure that stands. */
const negatable = (f: Fact): boolean => f.state !== "OK" || f.label === "RULE_PROPOSED";

function besideFigure(lower: string, cited: readonly Fact[]): boolean {
  if (!words(lower).every((w) => BESIDE_A_FIGURE.has(w))) return false;
  if (/\bwrote\b/.test(lower) && !cited.every((f) => f.source === "ASKER")) return false;
  if (/\b(not|cannot)\b/.test(lower) && !cited.some(negatable)) return false;
  if (/\b(has|have)\b(?! (been|slotvalue lent)\b)/.test(lower)) return false;
  if (/\b(you|slotvalue) (still |also )?owes?\b/.test(lower)) return false;
  // A rule that is not yet in force does wait for the members.
  const rest = cited.some((f) => f.label.startsWith("RULE_")) ? lower.replace(/\bwaits? for the members\b/, "") : lower;
  // "The bill is for you" puts it on somebody; a figure says whose it is, never whose it should be.
  if (/\b(for|on) (you|your|slotvalue|the members?|members?)\b/.test(rest)) return false;
  if (cited.some((f) => f.label === "GROUP_DEBT") && /\b(you|your|members?|their)\b/.test(lower)) return false;
  if (/\bowes?\b/.test(lower) && !cited.some((f) => f.label === "GROUP_DEBT")) return false;
  return !/\bneeds? your signature\b/.test(lower) ||
    cited.some((f) => f.label === "RULE_SIGNATURES" || (f.state === "UNFINISHED" && f.pending === "SIGNATURE"));
}

/** A form made ready in this turn: the one thing Sync does itself. */
const FILLED = /^i (filled|prepared) a form for you to check\.?$/;

/**
 * `lower` is the sentence without accents, in small letters, its slots written as one word. `printed` are the facts it
 * cites and prints, `drafted` whether the answer carries a form.
 */
export const inClosedForm = (lower: string, printed: readonly Fact[], drafted: boolean): boolean =>
  printed.length > 0 ? besideFigure(lower, printed) : drafted && FILLED.test(lower);
