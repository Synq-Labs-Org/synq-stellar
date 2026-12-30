/**
 * The member's own money taken from a coin group or put into one, newest first. Only from what is on record as confirmed
 * on the ledger: the amounts and the account they belong to are the ledger's own events, checked by the database against
 * the group's recorded vault and coins. Reads only, and only the actor's rows.
 */
import type { Pool } from "@sync-stellar/ledger";
import type { WalletGroupMoves } from "@sync-stellar/schemas";

interface Row {
  id: string; group_id: string; group_name: string; tx_hash: string; at: Date; direction: "IN" | "OUT";
  amounts: { assetId: string; atoms: string }[] | null;
}

/*
 * A move is the actor's where the ledger names their account as whose money it was: what they put in, what they took
 * out, what the service paid them from a queue, and what somebody paid them out as a former member. Where the ledger's
 * events could not be read, only a confirmed send that is by its own record the actor's deposit or withdrawal is listed,
 * with no figure: the sponsored operation they signed, or the service's payment of their queued request.
 */
const MOVES = `
  WITH mine AS (SELECT smart_account AS account FROM users WHERE id = $1 AND smart_account IS NOT NULL),
  found AS (
    SELECT e.id, e.updated_at AS at, e.tx_hash, e.group_id, tx_state_amounts(e.group_id, $1, e.effect) AS said,
        CASE WHEN o.kind = 'DEPOSIT' THEN 'OUT'
             WHEN o.kind = 'REDEEM_IN_KIND' THEN 'IN'
             WHEN starts_with(e.action_key, 'asset-withdrawal:' || a.vault || ':' || mine.account || ':') AND split_part(e.action_key, ':', 5) = 'pay' THEN 'IN'
        END AS recorded
      FROM mine
      JOIN memberships m ON m.user_id = $1
      JOIN asset_groups a ON a.group_id = m.group_id
      JOIN executions e ON e.group_id = a.group_id AND e.state IN ('CONFIRMED','RECONCILED') AND e.tx_hash IS NOT NULL
      LEFT JOIN operations o ON o.user_id = $1 AND e.action_key = 'sponsor:' || o.user_id || ':' || o.id
     WHERE e.effect->'moves' @> jsonb_build_array(jsonb_build_object('party', mine.account))
        OR o.kind IN ('DEPOSIT','REDEEM_IN_KIND')
        OR starts_with(e.action_key, 'asset-withdrawal:' || a.vault || ':' || mine.account || ':')
  ),
  moves AS (
    SELECT id, at, tx_hash, group_id,
        CASE WHEN said->>'ownMoney' = 'true' AND said->>'moved' IN ('deposit','take','pay_former') THEN said->'amounts' END AS amounts,
        CASE WHEN said->>'ownMoney' = 'true' AND said->>'moved' = 'deposit' THEN 'OUT'
             WHEN said->>'ownMoney' = 'true' AND said->>'moved' IN ('take','pay_former') THEN 'IN'
             WHEN said = '{}' THEN recorded
        END AS direction
      FROM found
  )`;

export async function walletGroupMoves(pool: Pool, userId: string, page: { before?: string | undefined; limit?: number | undefined }): Promise<WalletGroupMoves> {
  const limit = page.limit ?? 50;
  const { rows } = await pool.query<Row>(
    `${MOVES}
     SELECT v.id, v.group_id, g.name AS group_name, v.tx_hash, v.at, v.direction, v.amounts
       FROM moves v JOIN groups g ON g.id = v.group_id
      WHERE v.direction IS NOT NULL
        AND ($2::uuid IS NULL OR (v.at, v.id) < (SELECT at, id FROM moves WHERE id = $2::uuid AND direction IS NOT NULL))
      ORDER BY v.at DESC, v.id DESC LIMIT $3`,
    [userId, page.before ?? null, limit + 1]);
  const moves = rows.slice(0, limit);
  return {
    moves: moves.map((r) => ({
      id: r.id, direction: r.direction, groupId: r.group_id, groupName: r.group_name, amounts: r.amounts, txHash: r.tx_hash, at: r.at.toISOString(),
    })),
    next: rows.length > limit ? moves.at(-1)!.id : null,
  };
}
