/**
 * Short-lived rows the service no longer reads. Executions, events, intents and plans are records and are kept.
 * Unresolved work keeps the rows it is followed through.
 */
import { withTransaction, type Pool } from "./db.ts";

export const DEFAULT_RETENTION_DAYS = {
  sessions: 1, replies: 7, unknownReplies: 30, registrations: 1, operations: 30, challenges: 1, memberEvents: 30,
  emailOutbox: 7, emailWebhooks: 7, loginUsage: 35,
};

export async function pruneExpired(pool: Pool, keep: typeof DEFAULT_RETENTION_DAYS = DEFAULT_RETENTION_DAYS): Promise<void> {
  await withTransaction(pool, async (db) => {
    const days = (n: number) => `${n} days`;
    await db.query("DELETE FROM sessions WHERE expires_at < now() - $1::interval OR revoked_at < now() - $1::interval", [days(keep.sessions)]);
    // A response that may still be asked for again, and longer where the outcome was never learned.
    await db.query(`DELETE FROM api_idempotency WHERE (state = 'DONE' AND created_at < now() - $1::interval)
      OR created_at < now() - $2::interval`, [days(keep.replies), days(keep.unknownReplies)]);
    await db.query("DELETE FROM registration_usage WHERE day < (now() AT TIME ZONE 'UTC')::date - $1::int", [keep.registrations]);
    // Kept a day past its end: a released or expired hold still says who must wait.
    await db.query("DELETE FROM username_holds WHERE expires_at < now() - interval '1 day'");
    // A member's oldest live events, as an unbroken run from the start. The stream remembers how far, and a client
    // behind that point is told to reload. Messages themselves are kept.
    await db.query(`WITH cut AS (SELECT user_id, max(seq) AS seq FROM member_events WHERE occurred_at < now() - $1::interval GROUP BY user_id),
      marked AS (UPDATE member_streams s SET pruned_to = cut.seq FROM cut WHERE s.user_id = cut.user_id)
      DELETE FROM member_events e USING cut WHERE e.user_id = cut.user_id AND e.seq <= cut.seq`, [days(keep.memberEvents)]);
    await db.query(`DELETE FROM operations o WHERE o.created_at < now() - $1::interval
      AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.action_key = 'sponsor:' || o.user_id || ':' || o.id
        AND (e.state NOT IN ('CONFIRMED','RECONCILED','REJECTED','FAILED') OR (o.group_id IS NULL AND o.kind <> 'WAKE_PAYMENT' AND o.synced_at IS NULL)))`, [days(keep.operations)]);
    // Also removes the display names of registrations that were never finished.
    await db.query(`DELETE FROM challenges c WHERE c.expires_at < now() - $1::interval
      AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.id = c.id)`, [days(keep.challenges)]);
    // Finished or long-expired outbox rows, webhook dedupe keys, challenges, step-ups, and usage past the monthly cap window.
    await db.query(`DELETE FROM email_outbox WHERE (state IN ('ACCEPTED','FAILED','DROPPED') AND COALESCE(done_at, expires_at) < now() - $1::interval)
      OR expires_at < now() - $1::interval`, [days(keep.emailOutbox)]);
    await db.query("DELETE FROM email_webhook_events WHERE received_at < now() - $1::interval", [days(keep.emailWebhooks)]);
    await db.query("DELETE FROM email_challenges WHERE expires_at < now() - $1::interval", [days(keep.challenges)]);
    await db.query("DELETE FROM step_ups WHERE expires_at < now() - $1::interval", [days(keep.challenges)]);
    await db.query("DELETE FROM wallet_login_challenges WHERE expires_at < now() - $1::interval", [days(keep.challenges)]);
    await db.query("DELETE FROM login_usage WHERE at < now() - $1::interval", [days(keep.loginUsage)]);
  });
}
