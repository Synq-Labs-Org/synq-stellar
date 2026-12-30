/**
 * The member's own unfinished payments and deposits, so that a second device can pick one up. References and public
 * state only: nothing that could be signed or sent, and never anybody else's. A group is named only while the member
 * is in it.
 */
import type { OpenIntentList } from "../../../packages/schemas/src/index.ts";
import type { Pool } from "pg";

/**
 * A payment is unfinished until it is closed, which includes one that ended while its signature could still land. A
 * funding deposit is unfinished until it is credited or returned; one that nothing was ever sent for drops out a day
 * after it expired.
 */
const OPEN = `
  SELECT CASE WHEN terms->>'kind' = 'SWAP' THEN 'SWAP' WHEN terms ? 'deposit' THEN 'GROUP_DEPOSIT' ELSE 'PAYMENT' END AS kind, id::text AS id, state, '{}'::text[] AS flags,
         terms->'deposit'->>'groupId' AS group_id
    FROM payment_intents WHERE user_id = $1 AND closed_at IS NULL
  UNION ALL
  SELECT 'WALLET_SEND', id::text, state, '{}'::text[], NULL FROM wallet_sends WHERE user_id = $1 AND closed_at IS NULL
  UNION ALL
  SELECT 'FUNDING_DEPOSIT', id::text, state, flags, group_id::text
    FROM deposit_intents WHERE user_id = $1 AND credit_tx IS NULL AND state <> 'CREDITED'
     AND body->'progress'->>'recoveredTx' IS NULL AND NOT ('FAILED_PRE_BURN' = ANY(flags))
     AND NOT (expires_at < now() - interval '1 day' AND state IN ('CREATED','READY') AND flags = '{}'
              AND body->'progress'->>'burnIssuedAt' IS NULL AND body->'progress'->>'sourceTx' IS NULL)`;

export async function openIntents(pool: Pool, userId: string, page: { before?: string | undefined; limit?: number | undefined }): Promise<OpenIntentList> {
  const limit = page.limit ?? 50;
  const { rows } = await pool.query<{ kind: OpenIntentList["intents"][number]["kind"]; id: string; state: string; flags: string[]; group_id: string | null }>(
    `SELECT kind, id, state, flags,
            (SELECT m.group_id::text FROM memberships m WHERE m.user_id = $1 AND m.group_id::text = open.group_id AND m.status = 'ACTIVE') AS group_id
       FROM (${OPEN}) open WHERE $2::text IS NULL OR id < $2 ORDER BY id DESC LIMIT $3`, [userId, page.before ?? null, limit + 1]);
  const intents = rows.slice(0, limit).map((r) => ({ kind: r.kind, id: r.id, state: r.state, flags: r.flags, groupId: r.group_id }));
  return { intents, next: rows.length > limit ? intents.at(-1)!.id : null };
}
