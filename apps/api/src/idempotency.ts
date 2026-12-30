import type { Pool } from "pg";
import { Refusal } from "@sync-stellar/domain";

export type Claim = { readonly fresh: true } | { readonly fresh: false; readonly response: unknown };

export function idempotencyStore(pool: Pool) {
  return {
    /** Atomic: of two concurrent requests with one key, exactly one gets `fresh`. */
    /** `rerun`: the request runs again instead of being answered from store, as its service answers it the same. */
    async claim(scope: string, key: string, digest: string, rerun = false): Promise<Claim> {
      for (let attempt = 0; attempt < 3; attempt++) {
        const inserted = await pool.query(
          `INSERT INTO api_idempotency (scope, key, request_digest, state) VALUES ($1, $2, $3, 'IN_PROGRESS') ON CONFLICT DO NOTHING`,
          [scope, key, digest],
        );
        if (inserted.rowCount === 1) return { fresh: true };
        const found = await pool.query<{ request_digest: string; state: string; response: unknown }>(
          "SELECT request_digest, state, response FROM api_idempotency WHERE scope = $1 AND key = $2",
          [scope, key],
        );
        const row = found.rows[0];
        if (!row) continue; // Released between the two statements.
        if (row.request_digest !== digest) throw new Refusal("IDEMPOTENCY_CONFLICT");
        if (row.state === "IN_PROGRESS") throw new Refusal("IDEMPOTENCY_IN_PROGRESS");
        if (rerun) return { fresh: false, response: null };
        if (row.state === "UNKNOWN") throw new Refusal("IDEMPOTENCY_OUTCOME_UNKNOWN");
        if (row.response === null) throw new Refusal("IDEMPOTENCY_REPLAY_UNAVAILABLE");
        return { fresh: false, response: row.response };
      }
      throw new Refusal("IDEMPOTENCY_IN_PROGRESS");
    },
    async complete(scope: string, key: string, response: unknown): Promise<void> {
      await pool.query("UPDATE api_idempotency SET state = 'DONE', response = $3::jsonb WHERE scope = $1 AND key = $2",
        [scope, key, response === null ? null : JSON.stringify(response)]);
    },
    /** For a refusal, which promises that nothing happened: the same key may be tried again. */
    async release(scope: string, key: string): Promise<void> {
      await pool.query("DELETE FROM api_idempotency WHERE scope = $1 AND key = $2", [scope, key]);
    },
    async unknown(scope: string, key: string): Promise<void> {
      await pool.query("UPDATE api_idempotency SET state = 'UNKNOWN' WHERE scope = $1 AND key = $2", [scope, key]);
    },
  };
}
