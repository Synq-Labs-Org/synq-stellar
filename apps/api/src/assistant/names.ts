/**
 * The name shown for each person of one turn. Display names are chosen freely, so a name is shown with the @username
 * when it could pass for another: two that look alike, one that holds an "@" and so could pass for that form, and one
 * with a letter of another script than Latin, since many of those look like Latin letters.
 */
import { stripUnseen } from "@sync-stellar/assistant/clean";
import type { Person } from "./store.ts";

/** The most letters a shown answer gives a name. */
const LETTERS = 60;

/** Whole characters up to so many letters. */
function cut(text: string, letters: number): string {
  let out = "";
  for (const c of text) { if (out.length + c.length > letters) break; out += c; }
  return out;
}

const flat = (name: string): string => stripUnseen(name).replace(/\s+/g, " ").trim();
/** A letter is judged with the marks on it, so only letters are looked at. */
const OTHER_SCRIPT = /(?!\p{Script=Latin})\p{L}/u;

/** What two names that look the same have in common: no accents, and i, l, 1, | or o, 0 as one. Never shown. */
const looks = (name: string): string => flat(cut(flat(name), LETTERS).normalize("NFKC").toLowerCase()
  .normalize("NFD").replace(/\p{M}/gu, "").replace(/[i1|ı]/g, "l").replace(/0/g, "o"));

export function shownNames(people: readonly Person[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const { name } of people) count.set(looks(name), (count.get(looks(name)) ?? 0) + 1);
  return new Map(people.map(({ id, name, username }) => {
    const seen = flat(name).normalize("NFKC");
    if (count.get(looks(name)) === 1 && !seen.includes("@") && !OTHER_SCRIPT.test(seen)) return [id, flat(name)];
    const which = username === null ? " (no @username)" : ` (@${username})`;
    // The name gives way, never the username.
    return [id, `${cut(flat(name), LETTERS - which.length).trimEnd()}${which}`];
  }));
}
