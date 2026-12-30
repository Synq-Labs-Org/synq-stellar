/**
 * Counts per person and day, in this process's memory only. A row in the database, even a bare count, would be written
 * beside the private transaction it counts and tie the two by the database's own ordering. A restart starts them again;
 * the relayer's daily budget, which names nobody, is what bounds the cost.
 */
import { Refusal } from "@sync-stellar/domain";

export interface PersonLimits { readonly relay: number; readonly quote: number; readonly swap: number; readonly address: number; /** A one-time address bringing money or its reserve home. */ readonly home: number }
export const PERSON_LIMITS: PersonLimits = { relay: 40, quote: 60, swap: 20, address: 3, home: 100 };

export function personCounts(limits: PersonLimits, today: () => string = () => new Date().toISOString().slice(0, 10)) {
  let day = today();
  const used = new Map<string, number>();
  return {
    /** Takes one, or refuses. The returned function gives it back, for what was never sent. */
    take(kind: keyof PersonLimits, userId: string): () => void {
      if (day !== today()) {
        day = today();
        used.clear();
      }
      const key = `${kind}:${userId}`;
      const count = used.get(key) ?? 0;
      if (count >= limits[kind]) throw new Refusal("QUOTA_EXCEEDED");
      used.set(key, count + 1);
      return () => { used.set(key, (used.get(key) ?? 1) - 1); };
    },
  };
}
export type PersonCounts = ReturnType<typeof personCounts>;
