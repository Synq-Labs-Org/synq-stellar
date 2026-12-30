/**
 * The help passages. The model only chooses which; the app shows the text as it stands here. No entry, no answer.
 */
import { ENTRIES, type Entry } from "./entries.ts";

export { ENTRIES, type Entry } from "./entries.ts";

/** One `explain` call may ask for this many; a tool result holds no more. */
export const MAX_PASSAGES = 4;

const byId: ReadonlyMap<string, Entry> = new Map(ENTRIES.map((e) => [e.id, e]));

export const topics = (): { id: string; title: string }[] => ENTRIES.map(({ id, title }) => ({ id, title }));

/** In the order asked. An unknown id gives nothing, and one asked twice is given once. */
export function find(ids: readonly string[]): { id: string; title: string; text: string }[] {
  const found: { id: string; title: string; text: string }[] = [];
  for (const id of new Set(ids)) {
    const e = byId.get(id);
    if (e) found.push({ id: e.id, title: e.title, text: e.text });
    if (found.length === MAX_PASSAGES) break;
  }
  return found;
}
