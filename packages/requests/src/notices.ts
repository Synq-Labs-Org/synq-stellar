/**
 * In-app notices about requests. The database writes them with the change itself (migration 0022), and the existing member
 * event stream (CHANGE) wakes the client. Nothing is sent outside the app: no push, no email.
 */
import { announcing, notFound, requireId, requireUser } from "@sync-stellar/conversation";
import type { Pool } from "pg";

export interface Notice {
  readonly id: string;
  readonly kind: "RECEIVED" | "DECLINED" | "CANCELLED" | "EXPIRED" | "PAID" | "ATTENTION";
  readonly requestId: string;
  /** The other member of the request. */
  readonly personId: string;
  readonly createdAt: string;
  readonly read: boolean;
}

/** The member's own, newest first. */
export async function listNotices(pool: Pool, userId: string): Promise<{ notices: Notice[]; unread: number }> {
  requireUser(userId);
  const { rows } = await pool.query<{ id: string; kind: Notice["kind"]; request_id: string; person: string; created_at: Date; read_at: Date | null }>(
    `SELECT n.id, n.kind, n.request_id, CASE WHEN r.requester = $1 THEN r.payer ELSE r.requester END AS person, n.created_at, n.read_at
       FROM payment_notices n JOIN payment_requests r ON r.id = n.request_id
      WHERE n.user_id = $1 ORDER BY n.created_at DESC, n.id DESC LIMIT 100`, [userId]);
  const count = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM payment_notices WHERE user_id = $1 AND read_at IS NULL", [userId]);
  return {
    notices: rows.map((r) => ({
      id: r.id, kind: r.kind, requestId: r.request_id, personId: r.person, createdAt: r.created_at.toISOString(), read: r.read_at !== null,
    })),
    unread: count.rows[0]!.n,
  };
}

export async function markNoticeRead(pool: Pool, userId: string, noticeId: string): Promise<void> {
  requireUser(userId);
  const id = requireId(noticeId);
  await announcing(pool, async (client, emit) => {
    const own = await client.query<{ read_at: Date | null }>("SELECT read_at FROM payment_notices WHERE id = $1 AND user_id = $2 FOR UPDATE", [id, userId]);
    if (!own.rows[0]) throw notFound();
    if (own.rows[0].read_at) return;
    await client.query("UPDATE payment_notices SET read_at = now() WHERE id = $1", [id]);
    emit.changed(userId);
  });
}
