/** Who has let Sync in: the operator's switch and allowance, each group's switch, each person's switch and yes. */
import { write, type Database, type Queryable } from "./db.ts";

const EVERYTHING = "00000000-0000-0000-0000-000000000000";

const flip = (client: Queryable, scope: "ALL" | "GROUP" | "PERSON", id: string, on: boolean, by: string | null,
  reason: "MEMBER" | "OPERATOR" | "INCIDENT", noticeVersion: number | null = null) => client.query(
  // On since: a person switching on for the first time was never off, so no words of theirs are older than that.
  `INSERT INTO ai_switches (scope, scope_id, is_on, changed_by, reason, changed_at, notice_version)
     VALUES ($1::text, $2, $3, $4, $5, CASE WHEN $1::text = 'PERSON' AND $3 THEN 'epoch' ELSE statement_timestamp() END, $6)
     ON CONFLICT (scope, scope_id) DO UPDATE SET is_on = $3, changed_by = $4, reason = $5,
       -- Saying again what already holds does not move it.
       changed_at = CASE WHEN ai_switches.is_on = $3 THEN ai_switches.changed_at ELSE statement_timestamp() END,
       notice_version = CASE WHEN $3 THEN coalesce($6, ai_switches.notice_version) ELSE NULL END`,
  [scope, id, on, by, reason, noticeVersion]);

/** Open turns that may no longer run are ended at once. */
const stopOpen = (client: Queryable, reason: "AI_OFF" | "GROUP_OFF" | "STOPPED", where: string, values: unknown[]) => client.query(
  `UPDATE ai_turns SET state = 'STOPPED', reason = '${reason}', ended_at = statement_timestamp() WHERE state IN ('QUEUED', 'RUNNING') AND ${where}`, values);

export function createAccess(db: Database) {
  return {
    /** Operator: everything on or off. */
    setEverything: (on: boolean, reason: "OPERATOR" | "INCIDENT" = "OPERATOR"): Promise<void> => write(db, async (client) => {
      await flip(client, "ALL", EVERYTHING, on, null, reason);
      if (!on) await stopOpen(client, "AI_OFF", "true", []);
    }),

    /** Operator: lets a group in, or takes it out again. */
    allowGroup: (groupId: string, allowed: boolean): Promise<void> => write(db, async (client) => {
      if (allowed) await client.query("INSERT INTO ai_allowed_groups (group_id) VALUES ($1) ON CONFLICT DO NOTHING", [groupId]);
      else {
        await client.query("DELETE FROM ai_allowed_groups WHERE group_id = $1", [groupId]);
        await stopOpen(client, "GROUP_OFF", "group_id = $1", [groupId]);
      }
    }),

    /** Any member, for the whole group. False for anybody else. */
    setGroup: (userId: string, groupId: string, on: boolean): Promise<boolean> => write(db, async (client) => {
      const member = await client.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE'", [groupId, userId]);
      if (!member.rowCount) return false;
      await flip(client, "GROUP", groupId, on, userId, "MEMBER");
      if (!on) await stopOpen(client, "GROUP_OFF", "group_id = $1", [groupId]);
      return true;
    }),

    /**
     * A person's own switch. Off, set by them, holds whatever a group does. Never set, their yes in a group governs their
     * words there; a private question needs it on. A private question about no group
     * needs only this and a place in a group that was let in, so the page shows the same notice as for a group before switching it on.
     */
    setPerson: (userId: string, on: boolean, noticeVersion: number | null): Promise<void> => write(db, async (client) => {
      await flip(client, "PERSON", userId, on, userId, "MEMBER", on ? noticeVersion : null);
      if (!on) await stopOpen(client, "AI_OFF", "asker = $1", [userId]);
    }),

    /**
     * A member's yes, from now on, and for `question`, the one message they asked it with. A yes given before they last
     * joined no longer counts, so a new one is written. False for somebody who is not a member, and for a question that
     * is not their own message in this group since they joined.
     *
     * No turn is made without it, so for a first question the order is: the message is saved, then this with its id,
     * then `forMessage`.
     */
    giveConsent: (userId: string, groupId: string, noticeVersion: number, question: string | null = null): Promise<boolean> => write(db, async (client) => {
      const member = await client.query(
        `SELECT 1 FROM memberships m WHERE m.group_id = $1 AND m.user_id = $2 AND m.status = 'ACTIVE'
            AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM chat_events e WHERE e.id = $3 AND e.group_id = m.group_id AND e.actor = m.user_id::text
                  AND e.kind = 'MESSAGE' AND NOT (e.payload ? 'erased') AND e.occurred_at >= m.joined_at
                  AND NOT EXISTS (SELECT 1 FROM ai_consents c WHERE c.group_id = m.group_id AND c.user_id = m.user_id
                                    AND c.revoked_at IS NULL AND c.granted_at >= m.joined_at AND e.occurred_at < c.granted_at
                                    -- The same yes sent twice is no older message.
                                    AND c.question_event IS DISTINCT FROM e.id)))
          FOR SHARE`, [groupId, userId, question]);
      if (!member.rowCount) return false;
      await client.query(
        `UPDATE ai_consents c SET revoked_at = statement_timestamp(),
                revoked_reason = CASE WHEN c.granted_at < m.joined_at THEN 'MEMBER' ELSE 'NOTICE' END
           FROM memberships m WHERE c.group_id = $1 AND c.user_id = $2
            AND c.revoked_at IS NULL AND m.group_id = c.group_id AND m.user_id = c.user_id
            AND (c.granted_at < m.joined_at OR c.notice_version < $3)`, [groupId, userId, noticeVersion]);
      await client.query(
        "INSERT INTO ai_consents (group_id, user_id, notice_version, question_event) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [groupId, userId, noticeVersion, question]);
      return true;
    }),

    /** Takes the yes back and ends their open turns in the group. Also for somebody who has since left. */
    withdrawConsent: (userId: string, groupId: string): Promise<void> => write(db, async (client) => {
      await client.query("UPDATE ai_consents SET revoked_at = statement_timestamp(), revoked_reason = 'MEMBER' WHERE group_id = $1 AND user_id = $2 AND revoked_at IS NULL", [groupId, userId]);
      await stopOpen(client, "STOPPED", "group_id = $1 AND asker = $2", [groupId, userId]);
    }),
  };
}
export type Access = ReturnType<typeof createAccess>;
