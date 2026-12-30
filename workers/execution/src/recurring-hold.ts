/**
 * The last check before a recurring buy's ticket is signed: the members may have stopped it, or the group may have
 * changed, after the ticket was queued. A ticket that is not a recurring buy's is not affected.
 */
import { Refusal } from "@sync-stellar/domain";
import type { MovePlan } from "@sync-stellar/kernel";
import type { Queryable } from "@sync-stellar/ledger";

/** Why the recurring buy may no longer buy, or null. Also null for a schedule that is not a member's recurring buy. */
export async function recurringProblem(db: Queryable, id: string): Promise<string | null> {
  const { rows } = await db.query<{ status: string; same: boolean }>(
    `SELECT b.status, (SELECT jsonb_agg(m.user_id ORDER BY m.user_id) FROM memberships m WHERE m.group_id = b.group_id AND m.status = 'ACTIVE')
       IS NOT DISTINCT FROM b.terms->'members' AS same FROM recurring_buys b WHERE b.id::text = $1`, [id]);
  const row = rows[0];
  if (!row) return null;
  if (row.status !== "ACTIVE") return "STOPPED_BY_MEMBER";
  return row.same ? null : "MEMBERS_CHANGED";
}

export async function assertNotStopped(db: Queryable, plan: MovePlan): Promise<void> {
  if (plan.action !== "ENTER") return;
  // The slot's ticket nonce is the hash of its action key, so the slot is found from the ticket alone.
  const { rows } = await db.query<{ schedule_id: string; slot: number }>(
    "SELECT schedule_id, slot FROM dca_slots WHERE encode(sha256(convert_to(action_key, 'UTF8')), 'hex') = $1", [plan.nonce]);
  if (!rows[0]) return;
  const problem = await recurringProblem(db, rows[0].schedule_id);
  if (problem) throw new Refusal(problem, { schedule: rows[0].schedule_id });
}
