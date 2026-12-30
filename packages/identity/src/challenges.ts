/** Single-use, expiring challenges. Any attempt to use one consumes it, successful or not. */
import type { Queryable } from "@sync-stellar/ledger";
import { authFailed } from "./refuse.ts";

export interface ChallengeRecord {
  readonly id: string;
  readonly challenge: Buffer;
  readonly purpose: string;
  readonly userId: string | null;
  readonly origin: string;
  readonly rpId: string;
  readonly boundHash: string | null;
  readonly expiresAt: Date;
}

export interface ChallengeStore {
  insert(record: ChallengeRecord): Promise<void>;
  /** Marks the row consumed atomically. Returns the row, or says why it cannot be used. */
  consume(id: string, now: Date): Promise<ChallengeRecord | "REUSED" | "UNKNOWN">;
  /**
   * Accepts `counter` for the credential only if it grew. A counter that has only ever been 0 (synced passkeys) is not
   * meaningful and passes.
   */
  recordCounter(credentialId: string, counter: number): Promise<boolean>;
}

export async function takeChallenge(store: Pick<ChallengeStore, "consume">, id: string, now: Date, expected: {
  purpose: (purpose: string) => boolean; origin: string; rpId: string;
}): Promise<ChallengeRecord> {
  const found = await store.consume(id, now);
  if (found === "REUSED") throw authFailed("CHALLENGE_REUSED");
  if (found === "UNKNOWN") throw authFailed("CHALLENGE_UNKNOWN");
  if (found.expiresAt.getTime() <= now.getTime()) throw authFailed("CHALLENGE_EXPIRED");
  if (!expected.purpose(found.purpose)) throw authFailed("CHALLENGE_PURPOSE");
  if (found.origin !== expected.origin) throw authFailed("ORIGIN_MISMATCH");
  if (found.rpId !== expected.rpId) throw authFailed("RP_ID_MISMATCH");
  return found;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Row { id: string; challenge: Buffer; purpose: string; user_id: string | null; origin: string; rp_id: string; bound_hash: string | null; expires_at: Date }

const recordOf = (row: Row): ChallengeRecord => ({
  id: row.id, challenge: row.challenge, purpose: row.purpose, userId: row.user_id, origin: row.origin, rpId: row.rp_id, boundHash: row.bound_hash, expiresAt: row.expires_at,
});

/** The same answers as `consume`, marking nothing: for checks made before it is known that the challenge will be used. */
export function unconsumed(pool: Queryable): Pick<ChallengeStore, "consume"> {
  return {
    async consume(id) {
      if (!UUID.test(id)) return "UNKNOWN";
      const { rows } = await pool.query<Row & { consumed_at: Date | null }>("SELECT * FROM challenges WHERE id = $1", [id]);
      if (!rows[0]) return "UNKNOWN";
      return rows[0].consumed_at ? "REUSED" : recordOf(rows[0]);
    },
  };
}

export function createChallengeStore(pool: Queryable): ChallengeStore {
  return {
    async insert(r) {
      await pool.query(
        "INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, bound_hash, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [r.id, r.challenge, r.purpose, r.userId, r.origin, r.rpId, r.boundHash, r.expiresAt]);
    },
    async consume(id, now) {
      if (!UUID.test(id)) return "UNKNOWN";
      const { rows } = await pool.query<Row>("UPDATE challenges SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL RETURNING *", [id, now]);
      const row = rows[0];
      if (!row) return (await pool.query("SELECT 1 FROM challenges WHERE id = $1", [id])).rowCount ? "REUSED" : "UNKNOWN";
      return recordOf(row);
    },
    // One statement, so of two concurrent uses of one counter value exactly one passes.
    async recordCounter(credentialId, counter) {
      const done = await pool.query(
        "UPDATE credentials SET sign_count = $2::bigint WHERE credential_id = $1 AND (sign_count < $2::bigint OR (sign_count = 0 AND $2::bigint = 0))",
        [credentialId, counter]);
      return done.rowCount === 1;
    },
  };
}
