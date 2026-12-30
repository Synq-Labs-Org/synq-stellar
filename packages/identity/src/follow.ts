/**
 * Makes the database follow the chain about passkeys. The chain is the truth: a rule can leave an account without this
 * server hearing of it, through a lost reply or a change made elsewhere, and sessions opened with it would stay.
 */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { withAdvisoryLockIfFree, withTransaction, type Pool } from "@sync-stellar/ledger";
import { queuePasskeyNotice } from "./email-address.ts";
import { readRules, ruleOf } from "./rules.ts";
import { listCredentials, type Credential } from "./service.ts";
import { createSessions } from "./sessions.ts";

export interface FollowDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly webauthnVerifier: string;
}

/**
 * Only passkeys with a rule stay active, and a removal ends the user's sessions. Sessions do not record which passkey
 * opened them, so all of the user's end. A read that fails, or shows no rule at all, changes nothing: the contract never
 * lets the last rule go. The run that records a passkey as added or removed also writes the member's notice, in the same
 * transaction: a later run, or one at the same moment, finds nothing to record and says nothing.
 *
 * A node can answer from behind. Each passkey keeps the newest ledger it was seen at, and an answer older than that
 * records nothing about it: no removal, no return, no ended session and no notice.
 */
export async function syncAccount(
  deps: FollowDeps, userId: string, account: string, read: { minLedger?: number; archived?: boolean } = {},
): Promise<Credential[]> {
  const { pool, client, webauthnVerifier: verifier } = deps;
  const credentials = await listCredentials(pool, userId);
  const rules = await readRules(client, account, read.minLedger, read.archived);
  // An answer that names no ledger cannot be placed in time. Nothing is recorded from it, and a later read records it.
  if (!rules.length || !Number.isSafeInteger(rules.ledger)) throw new Refusal("READ_UNAVAILABLE");
  let removed = false;
  const working = credentials.filter((c) => ruleOf(rules, verifier, c) !== undefined);
  await pool.query("UPDATE credentials SET seen_ledger = $2 WHERE credential_id = ANY($1) AND (seen_ledger IS NULL OR seen_ledger < $2)",
    [working.map((c) => c.credentialId), rules.ledger]);
  for (const credential of credentials) {
    const onChain = ruleOf(rules, verifier, credential) !== undefined;
    if (onChain === credential.active) continue;
    const gone = onChain ? null : new Date();
    // One that was working and has no rule any more was removed. One still waiting was not.
    const recorded = await withTransaction(pool, async (db) => {
      const changed = await db.query(
        `UPDATE credentials SET revoked_at = $2, removed_at = $3, seen_ledger = $5
          WHERE credential_id = $1 AND (revoked_at IS NULL) = $4 AND (seen_ledger IS NULL OR seen_ledger <= $5)`,
        [credential.credentialId, gone, credential.active ? gone : null, credential.active, rules.ledger]);
      if (!changed.rowCount) return false;
      await queuePasskeyNotice(db, userId, !onChain ? "PASSKEY_REMOVED" : working.length > 2 ? "PASSKEY_THIRD" : "PASSKEY_ADDED");
      return true;
    });
    removed ||= recorded && !onChain;
  }
  if (removed) await createSessions(pool, { ttlSeconds: 1, now: Date.now }).revokeAll(userId);
  return listCredentials(pool, userId);
}

/** Account changes that were sent and have not been followed. */
const PENDING = `SELECT o.user_id::text AS id FROM operations o JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
  WHERE o.group_id IS NULL AND o.kind <> 'WAKE_PAYMENT' AND o.synced_at IS NULL AND e.state NOT IN ('PROPOSED','VALIDATED','RESERVED','SIMULATED') AND o.user_id::text > $1
  GROUP BY 1 ORDER BY 1 LIMIT $2`;
/** Members who are signed in and have a passkey that could have been removed. */
const SIGNED_IN = `SELECT u.id::text AS id FROM users u WHERE u.smart_account IS NOT NULL AND u.id::text > $1
  AND EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > now())
  AND (SELECT count(*) FROM credentials c WHERE c.user_id = u.id AND c.removed_at IS NULL) >= 2
  ORDER BY 1 LIMIT $2`;

/**
 * One run looks at no more than `limit` members of each kind and continues where the last one stopped. Runs never
 * overlap, in this process or across processes on one database. Lookups only; nothing is submitted.
 */
export function createAccountFollower(deps: FollowDeps & { limit?: number; log?: (line: string) => void }) {
  const { pool, client } = deps;
  const limit = deps.limit ?? 20;
  const after = new Map<string, string>();

  async function next(query: string): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>(query, [after.get(query) ?? "", limit]);
    after.set(query, rows.length < limit ? "" : rows.at(-1)!.id);
    return rows.map((r) => r.id);
  }

  async function follow(userId: string): Promise<void> {
    const account = (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId])).rows[0]?.smart_account;
    if (!account) return;
    // Only changes that had ended before the read are marked as followed.
    const ended = (await pool.query<{ id: string }>(
      `SELECT o.id FROM operations o JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
       WHERE o.user_id = $1 AND o.group_id IS NULL AND o.kind <> 'WAKE_PAYMENT' AND o.synced_at IS NULL AND e.state IN ('CONFIRMED','RECONCILED','FAILED','REJECTED')`, [userId])).rows;
    // No read from behind the network's latest ledger: a passkey just added must not look removed.
    const minLedger = (await (await client.rpc()).getLatestLedger()).sequence;
    await syncAccount(deps, userId, account, { minLedger, archived: true });
    if (ended.length) await pool.query("UPDATE operations SET synced_at = now() WHERE id = ANY($1::uuid[])", [ended.map((r) => r.id)]);
  }

  return async function run(): Promise<void> {
    await withAdvisoryLockIfFree(pool, "sync-stellar:follow-accounts", async () => {
      for (const userId of new Set([...await next(PENDING), ...await next(SIGNED_IN)])) {
        // A failed read leaves this member as they were, to be looked at again.
        await follow(userId).catch((error: unknown) => deps.log?.(`account follow failed ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`));
      }
    });
  };
}
