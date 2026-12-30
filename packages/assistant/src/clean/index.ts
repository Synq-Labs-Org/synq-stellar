/** The copy of a person's text that may be sent to Claude. The stored message is not touched. */
import { mentions, slot, type PersonRef } from "../shapes/index.ts";
import { stripUnseen } from "./invisible.ts";
import { defuseNames, markFalseCoins } from "./lookalikes.ts";
import { createNumbering, hidePrivate } from "./private.ts";

export { stripUnseen } from "./invisible.ts";
export { defuseNames, falseCoins, markFalseCoins } from "./lookalikes.ts";
export { createNumbering, hidePrivate, SECRET } from "./private.ts";

/** Only an exact @username of a member becomes their stand-in. Other names stay as they were written. */
function standIn(text: string, members: ReadonlyMap<string, PersonRef>): string {
  return text.split(/(\s+)/).map((chunk) => {
    let out = chunk;
    while (out.includes("@")) {
      const hit = mentions(out).find((m) => members.has(m.username));
      if (hit === undefined) break;
      out = out.slice(0, hit.span.start) + slot(members.get(hit.username)!) + out.slice(hit.span.end);
    }
    return out;
  }).join("");
}

/** One cleaner for one turn, so that the same address has the same number everywhere. `members` is by username. */
export function createCleaner(members: ReadonlyMap<string, PersonRef>): (text: string) => string {
  const number = createNumbering();
  return (text) => standIn(hidePrivate(markFalseCoins(defuseNames(stripUnseen(text))), number), members);
}

/**
 * Which address a turn's "address 1" stands for, when it stands in the asker's own question. The question is cleaned
 * first in a turn, so its addresses take the first numbers; nothing else is looked at.
 */
export function addressesIn(question: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  const number = createNumbering();
  hidePrivate(markFalseCoins(defuseNames(stripUnseen(question))), (what, value) => {
    const name = number(what, value);
    if (what === "address" && !found.has(name)) found.set(name, value);
    return name;
  });
  return found;
}

/** Cut by whole characters, never in the middle of a slot. */
export function cutText(text: string, letters: number): { readonly text: string; readonly cut: boolean } {
  if (text.length <= letters) return { text, cut: false };
  let end = letters - 1;
  if (/[\ud800-\udbff]/.test(text[end - 1] ?? "")) end--;
  let head = text.slice(0, end);
  const open = head.lastIndexOf("{{");
  if (open > head.lastIndexOf("}}")) head = head.slice(0, open);
  return { text: `${head}…`, cut: true };
}
