/** The exit check's two tables. No address is stored, and nothing here takes a lock that a withdrawal waits for. */
import type { GroupRehearsal } from "@sync-stellar/exit-check";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import type { ExitReason, ExitState, ExitUnchecked, ExitWarning } from "@sync-stellar/schemas";

export const ASK_EVERY_SECONDS = 300;
/** After money has gone into the group or out of it, the shared answer says nothing of it: the next may begin this soon. */
export const AFTER_MOVE_SECONDS = 60;
export const KEEP_DAYS = 30;

export interface Run { readonly id: string; readonly startedAt: Date; readonly failed: ExitUnchecked | null }
export interface Row {
  user_id: string | null; state: ExitState; reasons: ExitReason[]; why: ExitUnchecked | null; usdc: string | null; xlm: string | null;
  shares: string | null; locked: string | null; ledger: string | null; warnings: ExitWarning[];
}

/** What changes who holds what: money going in, and a part taken out or asked for. */
const MOVES = "('DEPOSIT','REDEEM_IN_KIND','REDEEM_REQUEST')";
/** Whether money moved into or out of group `$1` after `since`, by passkey or by a private address, confirmed. */
const movedSince = (since: string) => `(EXISTS (
    SELECT 1 FROM operations o JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
     WHERE o.group_id = $1::uuid AND o.kind IN ${MOVES} AND e.state IN ('CONFIRMED','RECONCILED') AND e.updated_at > ${since})
  OR EXISTS (SELECT 1 FROM private_operations p
     WHERE p.group_id = $1::uuid AND p.kind IN ${MOVES} AND p.state = 'CONFIRMED' AND p.settled_at > ${since}))`;
/** The last rehearsal of group `$1`, and when the next may begin: `$2` seconds after it, or `$3` after it if money has moved since. */
const LAST = `SELECT started_at, finished_at, started_at + make_interval(secs =>
      CASE WHEN ${movedSince("r.started_at")} THEN LEAST($3::float8, $2::float8) ELSE $2::float8 END) AS next
    FROM exit_check_runs r WHERE group_id = $1::uuid ORDER BY started_at DESC LIMIT 1`;

/** Records that a rehearsal of this group begins, or null where one began too lately. Two at once get one. */
export async function claim(pool: Pool, groupId: string, gapSeconds = ASK_EVERY_SECONDS): Promise<string | null> {
  return withTransaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('sync-stellar:exit-check:' || $1))", [groupId]);
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO exit_check_runs (group_id) SELECT $1::uuid WHERE NOT EXISTS (
         SELECT 1 FROM (${LAST}) last WHERE last.next > clock_timestamp())
       RETURNING id`, [groupId, gapSeconds, AFTER_MOVE_SECONDS]);
    return rows[0]?.id ?? null;
  });
}

/** Writes a rehearsal whole or not at all. Who is a member is asked here, so someone who left meanwhile is not named. */
export async function finish(pool: Pool, runId: string, groupId: string, found: GroupRehearsal): Promise<void> {
  await withTransaction(pool, async (db) => {
    const open = await db.query("UPDATE exit_check_runs SET finished_at = clock_timestamp(), ledger = $2, failed = $3, calls = $4 WHERE id = $1 AND finished_at IS NULL",
      [runId, found.ledger, found.failed, found.calls]);
    if (!open.rowCount) return;
    const { rows } = await db.query<{ user_id: string }>("SELECT user_id FROM memberships WHERE group_id = $1 AND status = 'ACTIVE' FOR SHARE", [groupId]);
    const members = new Set(rows.map((r) => r.user_id));
    for (const [n, r] of found.results.entries()) {
      const named = r.userId !== null && members.has(r.userId);
      if (!named && r.state === "NOTHING_IN") continue;
      await db.query(
        `INSERT INTO exit_check_results (run_id, n, user_id, state, reasons, why, usdc, xlm, shares, locked, ledger, warnings)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [runId, n, named ? r.userId : null, r.state, ...(named
          ? [r.reasons, r.why, r.amounts?.usdc.toString() ?? null, r.amounts?.xlm.toString() ?? null, r.shares?.toString() ?? null, r.locked?.toString() ?? null, r.ledger, r.warnings]
          : [[], null, null, null, null, null, r.ledger, []])]);
    }
  });
}

/** The last rehearsal that got to its end, with its results. */
export async function latest(pool: Pool, groupId: string): Promise<{ run: Run; rows: Row[] } | null> {
  const found = await pool.query<{ id: string; started_at: Date; failed: ExitUnchecked | null }>(
    "SELECT id, started_at, failed FROM exit_check_runs WHERE group_id = $1 AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1", [groupId]);
  const run = found.rows[0];
  if (!run) return null;
  const { rows } = await pool.query<Row>(
    "SELECT user_id, state, reasons, why, usdc, xlm, shares, locked, ledger, warnings FROM exit_check_results WHERE run_id = $1 ORDER BY n", [run.id]);
  return { run: { id: run.id, startedAt: run.started_at, failed: run.failed }, rows };
}

/** When the next may be asked for, and whether the last may still be running (here or in another copy of the API). */
export async function standing(pool: Pool, groupId: string): Promise<{ canAskAt: Date | null; unfinished: boolean }> {
  const { rows } = await pool.query<{ next: Date; early: boolean; unfinished: boolean }>(
    `SELECT next, next > clock_timestamp() AS early,
            finished_at IS NULL AND started_at + make_interval(secs => $2::float8) > clock_timestamp() AS unfinished
       FROM (${LAST}) last`, [groupId, ASK_EVERY_SECONDS, AFTER_MOVE_SECONDS]);
  const last = rows[0];
  return { canAskAt: last?.early ? last.next : null, unfinished: Boolean(last?.unfinished) };
}

/**
 * The group whose daily rehearsal is the most overdue, or null. One that did not get through, or was cut off by a
 * restart, is due again after an hour.
 */
export async function due(pool: Pool): Promise<string | null> {
  const { rows } = await pool.query<{ group_id: string }>(
    `SELECT a.group_id FROM asset_groups a
       LEFT JOIN LATERAL (SELECT started_at, finished_at, failed FROM exit_check_runs x WHERE x.group_id = a.group_id
         ORDER BY started_at DESC LIMIT 1) r ON true
      WHERE a.ready_at IS NOT NULL AND (r.started_at IS NULL
         OR r.started_at < clock_timestamp() - CASE WHEN r.finished_at IS NULL OR r.failed IS NOT NULL THEN interval '1 hour' ELSE interval '24 hours' END)
      ORDER BY r.started_at NULLS FIRST, a.group_id LIMIT 1`);
  return rows[0]?.group_id ?? null;
}

export async function forgetOld(pool: Pool): Promise<void> {
  await pool.query("DELETE FROM exit_check_runs WHERE started_at < clock_timestamp() - make_interval(days => $1)", [KEEP_DAYS]);
}
