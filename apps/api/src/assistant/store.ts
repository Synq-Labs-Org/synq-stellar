/** The few reads this folder needs beside the store of `@sync-stellar/assistant`. */
import { MONEY_LIMITS, isNearLimit, type TurnState } from "@sync-stellar/assistant/shapes";
import type { Database } from "@sync-stellar/assistant/postgres";

export interface Waiting { readonly waiting: number; readonly oldestSeconds: number }
export type Money = "PLENTY" | "LOW" | "NONE";
export interface Person { readonly id: string; readonly name: string; readonly username: string | null }

export function createStore(db: Database) {
  return {
    /** Just before a request leaves: is the turn still open, and may all it has read still be read? */
    async mayStillSend(turnId: string): Promise<"YES" | "STOPPED" | "SOURCE_GONE"> {
      const { rows } = await db.query<{ ok: boolean }>(
        "SELECT ai_reads_ok($1, o.kind, o.group_id, o.asker, false) AS ok FROM ai_open_turn($1) o", [turnId]);
      return rows[0] === undefined ? "STOPPED" : rows[0].ok ? "YES" : "SOURCE_GONE";
    },

    /** How many messages in the span Sync did read for this asker it was not allowed to read. */
    async unreadBeside(groupId: string, asker: string, read: readonly string[], question: string | null): Promise<number> {
      const { rows } = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM chat_events e JOIN memberships m ON m.group_id = e.group_id AND m.user_id = $2
          WHERE e.group_id = $1 AND e.kind = 'MESSAGE' AND NOT (e.payload ? 'erased') AND e.occurred_at >= m.joined_at
            AND e.seq >= coalesce((SELECT min(seq) FROM chat_events WHERE id = ANY($3::uuid[])), 0)
            AND e.id <> ALL($3::uuid[]) AND e.id IS DISTINCT FROM $4::uuid`,
        [groupId, asker, read, question]);
      return rows[0]!.n;
    },

    async people(userIds: readonly string[]): Promise<Person[]> {
      return (await db.query<Person>("SELECT id, display_name AS name, username FROM users WHERE id = ANY($1::uuid[])", [userIds])).rows;
    },

    async messages(ids: readonly string[]): Promise<Map<string, { at: string; text: string }>> {
      const { rows } = await db.query<{ id: string; occurred_at: Date; text: string }>(
        "SELECT id, occurred_at, payload->>'text' AS text FROM chat_events WHERE id = ANY($1::uuid[]) AND NOT (payload ? 'erased')", [ids]);
      return new Map(rows.map((r) => [r.id, { at: r.occurred_at.toISOString(), text: r.text }]));
    },

    async activeMembers(groupId: string): Promise<Set<string>> {
      const { rows } = await db.query<{ user_id: string }>("SELECT user_id FROM memberships WHERE group_id = $1 AND status = 'ACTIVE'", [groupId]);
      return new Set(rows.map((r) => r.user_id));
    },

    async turnStates(turnIds: readonly string[]): Promise<Map<string, TurnState>> {
      const { rows } = await db.query<{ id: string; state: TurnState }>("SELECT id, state FROM ai_turns WHERE id = ANY($1::uuid[])", [turnIds]);
      return new Map(rows.map((r) => [r.id, r.state]));
    },

    /** Whether the operator's switch is on. */
    async everythingOn(): Promise<boolean> {
      const { rows } = await db.query<{ is_on: boolean }>("SELECT is_on FROM ai_switches WHERE scope = 'ALL'");
      return rows[0]?.is_on === true;
    },

    /** The switches and the yes as they stand for one person, perhaps in one group. The caller has checked membership. */
    async standing(userId: string, groupId: string | null, noticeVersion: number) {
      const { rows } = await db.query<{ own: "ON" | "OFF" | "UNSET"; allowed: boolean; group_on: boolean; consented: boolean; older_version: number | null }>(
        `SELECT coalesce((SELECT CASE WHEN NOT s.is_on THEN 'OFF'
                                      WHEN EXISTS (SELECT 1 FROM ai_person_on p WHERE p.user_id = $1) THEN 'ON'
                                      ELSE 'UNSET' END
                            FROM ai_switches s WHERE s.scope = 'PERSON' AND s.scope_id = $1), 'UNSET') AS own,
                EXISTS (SELECT 1 FROM ai_allowed_groups WHERE group_id = $2) AS allowed,
                coalesce((SELECT is_on FROM ai_switches WHERE scope = 'GROUP' AND scope_id = $2), false) AS group_on,
                EXISTS (SELECT 1 FROM ai_consents c JOIN memberships m ON m.group_id = c.group_id AND m.user_id = c.user_id AND m.status = 'ACTIVE'
                  WHERE c.group_id = $2 AND c.user_id = $1 AND c.revoked_at IS NULL AND c.notice_version = $3 AND c.granted_at >= m.joined_at) AS consented,
                (SELECT max(c.notice_version) FROM ai_consents c JOIN memberships m ON m.group_id = c.group_id AND m.user_id = c.user_id AND m.status = 'ACTIVE'
                  WHERE c.group_id = $2 AND c.user_id = $1 AND c.granted_at >= m.joined_at AND c.notice_version < $3
                    AND (c.revoked_at IS NULL OR c.revoked_reason = 'NOTICE')) AS older_version`,
        [userId, groupId, noticeVersion]);
      const row = rows[0]!;
      return { me: row.own === "ON", own: row.own, allowed: row.allowed, on: row.group_on, consented: row.consented, olderVersion: row.older_version };
    },

    /** `everyone` only for the operator: a question only its asker sees must not show in a count others can read. */
    async waiting(everyone: boolean): Promise<Waiting> {
      const { rows } = await db.query<{ waiting: number; oldest: number }>(
        `SELECT count(*)::int AS waiting, coalesce(extract(epoch FROM statement_timestamp() - min(created_at)), 0)::int AS oldest
           FROM ai_turns WHERE state = 'QUEUED' AND ($1 OR kind = 'GROUP')`, [everyone]);
      return { waiting: rows[0]!.waiting, oldestSeconds: Math.max(0, rows[0]!.oldest) };
    },

    /** Replies Claude could not finish within the output limit since 00:00 UTC. Thinking counts towards that limit. */
    async cutOffToday(): Promise<number> {
      const { rows } = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ai_calls WHERE stop_reason IN ('max_tokens', 'model_context_window_exceeded')
            AND created_at >= date_trunc('day', statement_timestamp(), 'UTC')`);
      return rows[0]!.n;
    },

    /** How much of everybody's money for today and this month is left, as a level only. */
    async money(): Promise<Money> {
      const cost = "CASE state WHEN 'RESERVED' THEN reserved ELSE spent END";
      const { rows } = await db.query<{ day: string; month: string }>(
        `SELECT coalesce(sum(${cost}) FILTER (WHERE created_at >= date_trunc('day', statement_timestamp(), 'UTC')), 0) AS day,
                coalesce(sum(${cost}), 0) AS month
           FROM ai_calls WHERE created_at >= date_trunc('month', statement_timestamp(), 'UTC')`);
      const [day, month] = [BigInt(rows[0]!.day), BigInt(rows[0]!.month)];
      if (day >= MONEY_LIMITS.ALL_DAY || month >= MONEY_LIMITS.ALL_MONTH) return "NONE";
      return isNearLimit(day, "ALL_DAY") || isNearLimit(month, "ALL_MONTH") ? "LOW" : "PLENTY";
    },
  };
}
export type Store = ReturnType<typeof createStore>;
