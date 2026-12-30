/** TEST ONLY in-memory ChallengeStore. The Postgres one is covered by identity.integration.test.ts. */
import type { ChallengeRecord, ChallengeStore } from "../src/challenges.ts";

export function memoryChallenges(): ChallengeStore {
  const rows = new Map<string, ChallengeRecord & { consumed: boolean }>();
  const counters = new Map<string, number>();
  return {
    async insert(record) { rows.set(record.id, { ...record, consumed: false }); },
    async consume(id) {
      const row = rows.get(id);
      if (!row) return "UNKNOWN";
      if (row.consumed) return "REUSED";
      row.consumed = true;
      return row;
    },
    async recordCounter(credentialId, counter) {
      const last = counters.get(credentialId) ?? 0;
      if (counter === 0 && last === 0) return true;
      if (counter <= last) return false;
      counters.set(credentialId, counter);
      return true;
    },
  };
}
