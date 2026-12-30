/** The pool's notes, read from the ledger once and kept. Every caller is answered from the same copy, so asking tells nothing. */
import { Refusal } from "@sync-stellar/domain";
import { PRIVATE_NOTES_PAGE, type PrivateNotes } from "@sync-stellar/schemas";
import type { PoolNote, PoolReader } from "./chain.ts";

const AT_ONCE = 6;

export function noteCache(reader: PoolReader, options: { readonly maxAgeMs: number }) {
  const notes: PoolNote[] = [];
  let root = "0".repeat(64);
  let time = 0;
  let readAt = 0;
  let reading: Promise<void> | null = null;

  async function read(): Promise<void> {
    const started = Date.now();
    const head = await reader.head();
    // A node behind the one asked before: what is held stays.
    if (head.count < notes.length) return;
    while (notes.length < head.count) {
      const from = notes.length;
      const found = await Promise.all(Array.from({ length: Math.min(AT_ONCE, head.count - from) }, (_, i) => reader.note(from + i)));
      if (found.some((n, i) => n.position !== from + i)) throw new Refusal("READ_UNAVAILABLE");
      notes.push(...found);
    }
    root = head.root;
    time = head.time;
    readAt = started;
  }

  async function refresh(maxAgeMs = options.maxAgeMs): Promise<void> {
    if (readAt && Date.now() - readAt < maxAgeMs) return;
    reading ??= read().finally(() => { reading = null; });
    await reading;
  }

  return {
    /** Everything, read from the ledger now: what the test trader builds on. */
    async current(): Promise<{ count: number; root: string; time: number; notes: readonly PoolNote[] }> {
      await refresh(0);
      return { count: notes.length, root, time, notes: [...notes] };
    },
    async page(from: number): Promise<PrivateNotes> {
      await refresh();
      return { from, count: notes.length, root, notes: notes.slice(from, from + PRIVATE_NOTES_PAGE) };
    },
  };
}
export type NoteCache = ReturnType<typeof noteCache>;
