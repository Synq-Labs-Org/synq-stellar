/**
 * The chat half of closing an account: the person leaves everybody's lists, their name leaves the lines that told of
 * them, and, if they chose, the words of everything they wrote go. Blocks that others made against them stay.
 */
import type { PoolClient } from "pg";
import { ERASED_TEXT } from "./erase.ts";
import { NOTIFY_CHANNEL } from "./events.ts";
import { MESSAGE_COLUMNS, toMessage, type Emit, type MessageRow } from "./member-events.ts";

/** Erases every message this person wrote, by the same rule as erasing one. */
async function eraseEverything(client: PoolClient, emit: Emit, userId: string): Promise<void> {
  await client.query("SELECT set_config('sync.eraser', $1, true)", [userId]);
  const theirs = "actor = $1 AND kind = 'MESSAGE' AND NOT (payload ? 'erased')";
  const groups = (await client.query<{ group_id: string }>(`SELECT DISTINCT group_id FROM chat_events WHERE ${theirs} ORDER BY group_id`, [userId])).rows.map((r) => r.group_id);
  // In one order, and before the messages: a stream never passes an erasure's number without seeing it.
  await client.query("SELECT 1 FROM groups WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE", [groups]);
  await client.query(
    `WITH gone AS (UPDATE chat_events SET payload = $2::jsonb WHERE ${theirs} RETURNING group_id, seq)
     INSERT INTO message_erasures (group_id, seq) SELECT group_id, seq FROM gone ORDER BY group_id, seq`,
    [userId, JSON.stringify({ text: ERASED_TEXT, erased: true })]);
  // Records from before the agent stopped keeping what was said.
  const runs = await client.query<{ present: boolean }>("SELECT to_regclass('agent_runs') IS NOT NULL AS present");
  if (runs.rows[0]!.present) await client.query(`UPDATE agent_runs SET record = '{"erased":true}' WHERE group_id = ANY($1::uuid[]) AND record ? 'root'`, [groups]);
  for (const group of groups) await client.query("SELECT pg_notify($1, $2)", [NOTIFY_CHANNEL, group]);

  const direct = await client.query<MessageRow & { other: string }>(
    `UPDATE direct_messages m SET body = $2, erased_at = now() FROM direct_chats c
      WHERE c.id = m.chat_id AND m.sender = $1::uuid AND m.erased_at IS NULL
      RETURNING ${MESSAGE_COLUMNS.split(", ").map((column) => `m.${column}`).join(", ")}, CASE WHEN c.a = m.sender THEN c.b ELSE c.a END AS other`,
    [userId, ERASED_TEXT]);
  for (const row of direct.rows) {
    const message = toMessage(row);
    emit.message(userId, message);
    emit.message(row.other, message);
  }
}

/** "Ravi left." and "Ravi removed Ana." say the name. They are written again with the name the account has now. */
async function renameNotices(client: PoolClient, userId: string): Promise<void> {
  await client.query("SELECT set_config('sync.closer', $1, true)", [userId]);
  const changed = await client.query<{ group_id: string; seq: string }>(
    `WITH said AS (
       SELECT e.id, CASE WHEN e.payload ->> 'notice' = 'REMOVED' THEN
           (SELECT display_name FROM users WHERE id::text = e.payload ->> 'byUserId') || ' removed ' ||
           (SELECT display_name FROM users WHERE id::text = e.payload ->> 'userId') || '.'
         ELSE 'Closed account left.' ||
           CASE WHEN e.payload ->> 'text' LIKE '% The group''s rules still name %'
                  THEN ' The group''s rules still name Closed account, so the others need new rules.'
                WHEN e.payload ->> 'text' LIKE '% This group can no longer start its rules without %'
                  THEN ' This group can no longer start its rules without Closed account, so the others can make a new group.'
                ELSE '' END
         END AS text
         FROM chat_events e
        WHERE e.actor = 'system' AND e.kind = 'MESSAGE' AND e.payload ? 'notice' AND $1 IN (e.payload ->> 'userId', e.payload ->> 'byUserId'))
     UPDATE chat_events e SET payload = jsonb_set(e.payload, '{text}', to_jsonb(said.text)) FROM said
      WHERE e.id = said.id AND said.text IS NOT NULL
     RETURNING e.group_id, e.seq`,
    [userId]);
  // Sent to open screens the way an erasure is: the same message again, with other words.
  for (const row of changed.rows) {
    await client.query("INSERT INTO message_erasures (group_id, seq) VALUES ($1, $2) ON CONFLICT (group_id, seq) DO NOTHING", [row.group_id, row.seq]);
    await client.query("SELECT pg_notify($1, $2)", [NOTIFY_CHANNEL, row.group_id]);
  }
}

/** Call it in the closing transaction, inside `announcing`, after the account's name has been changed. */
export async function closeInChat(client: PoolClient, emit: Emit, userId: string, options: { eraseMessages: boolean }): Promise<void> {
  if (options.eraseMessages) await eraseEverything(client, emit, userId);
  await renameNotices(client, userId);

  // Everybody who saw them sees the change.
  const around = await client.query<{ id: string }>(
    `SELECT CASE WHEN a = $1 THEN b ELSE a END AS id FROM contacts WHERE $1 IN (a, b)
     UNION SELECT CASE WHEN sender = $1 THEN recipient ELSE sender END FROM contact_requests WHERE $1 IN (sender, recipient) AND state = 'PENDING'
     UNION SELECT invitee FROM group_invitations WHERE inviter = $1 AND state = 'PENDING'`, [userId]);
  await client.query("DELETE FROM contacts WHERE $1 IN (a, b)", [userId]);
  await client.query("UPDATE contact_requests SET state = 'CLOSED' WHERE $1 IN (sender, recipient) AND state <> 'CLOSED'", [userId]);
  await client.query("DELETE FROM contact_declines WHERE $1 IN (decliner, sender)", [userId]);
  await client.query("DELETE FROM blocks WHERE blocker = $1", [userId]);
  await client.query("UPDATE invite_links SET revoked_at = now() WHERE owner = $1 AND revoked_at IS NULL", [userId]);
  await client.query("UPDATE group_invitations SET state = 'WITHDRAWN' WHERE $1 IN (inviter, invitee) AND state = 'PENDING'", [userId]);
  await client.query("DELETE FROM member_events WHERE user_id = $1", [userId]);
  await client.query("DELETE FROM api_idempotency WHERE scope = $1", [`user:${userId}`]);
  emit.changed(...around.rows.map((r) => r.id).filter((id) => id !== userId));
}
