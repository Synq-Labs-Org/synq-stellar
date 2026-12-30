/**
 * Erasing one's own message. The words go for good, here and in every copy the server keeps; the message stays in its
 * place with its number and time, so that order, reading marks and paging do not move. Only the person who wrote it can:
 * system lines, cards and records of money have no author who may.
 */
import type { Pool, PoolClient } from "pg";
import type { EventEnvelope } from "@sync-stellar/plugin-sdk";
import { requireUser, transaction } from "./db.ts";
import { EVENT_COLUMNS, NOTIFY_CHANNEL, toEnvelope, type EventRow } from "./events.ts";
import { announcing, MESSAGE_COLUMNS, toMessage, type DirectMessage, type MessageRow } from "./member-events.ts";
import { notFound, requireId } from "./people.ts";

export const ERASED_TEXT = "Message removed";

/** Lets the database accept this one change, by this author, until the transaction ends. */
const nameEraser = (client: PoolClient, userId: string) => client.query("SELECT set_config('sync.eraser', $1, true)", [userId]);

/** The answer the server kept in case the send was repeated holds the words too. */
const forgetReply = (client: PoolClient, userId: string, clientKey: string | null) =>
  clientKey === null ? null : client.query("DELETE FROM api_idempotency WHERE scope = $1 AND key = $2", [`user:${userId}`, clientKey]);

/**
 * Somebody who has left can still erase what they wrote. Anything else, whether another person's message, a system line or
 * nothing at all, is answered alike. Erasing twice answers the same as once.
 */
export async function eraseGroupMessage(pool: Pool, userId: string, groupId: string, messageId: string): Promise<EventEnvelope> {
  requireUser(userId);
  const group = requireId(groupId);
  const message = requireId(messageId);
  return transaction(pool, async (client) => {
    const { rows } = await client.query<EventRow & { client_key: string | null }>(
      `SELECT ${EVENT_COLUMNS}, client_key FROM chat_events WHERE id = $3 AND group_id = $2 AND actor = $1 AND kind = 'MESSAGE'
          AND EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = $2 AND m.user_id::text = $1) FOR UPDATE`,
      [userId, group, message]);
    const found = rows[0];
    if (!found) throw notFound();
    if ((found.payload as { erased?: boolean }).erased) return toEnvelope(found);

    // Events are read after the group's row is free, so a stream never passes the erasure's number without seeing it.
    await client.query("SELECT 1 FROM groups WHERE id = $1 FOR NO KEY UPDATE", [group]);
    await nameEraser(client, userId);
    const erased = await client.query<EventRow>(
      `UPDATE chat_events SET payload = $2::jsonb WHERE id = $1 RETURNING ${EVENT_COLUMNS}`,
      [message, JSON.stringify({ text: ERASED_TEXT, erased: true })]);
    await client.query("INSERT INTO message_erasures (group_id, seq) VALUES ($1, $2)", [group, found.seq]);
    await forgetReply(client, userId, found.client_key);
    // A reading of their words that they never confirmed goes with the words. What they confirmed holds only their own choices.
    await client.query(
      "DELETE FROM preferences WHERE group_id = $1 AND user_id = $2 AND confirmed_at IS NULL AND $3::uuid = ANY(source_event_ids)",
      [group, userId, message]);
    // Records from before the agent stopped keeping what was said.
    const runs = await client.query<{ present: boolean }>("SELECT to_regclass('agent_runs') IS NOT NULL AS present");
    if (runs.rows[0]!.present) await client.query(`UPDATE agent_runs SET record = '{"erased":true}' WHERE group_id = $1 AND record ? 'root'`, [group]);
    await client.query("SELECT pg_notify($1, $2)", [NOTIFY_CHANNEL, group]);
    return toEnvelope(erased.rows[0]!);
  });
}

/** A message already sent on a stream whose words have since been erased. It does not move the stream's cursor. */
export type StreamedEvent = EventEnvelope & { readonly erasure?: true };

/**
 * Messages numbered up to `through` that were erased after the `after`th erasure, in the order it happened. Only somebody
 * in the group is told. Erasures are numbered while the group's row is held, so a later read never finds an earlier one.
 */
export async function readErasures(pool: Pool, userId: string, groupId: string, after: string, through: string): Promise<{ erased: StreamedEvent[]; upTo: string }> {
  const { rows } = await pool.query<EventRow & { n: string }>(
    `SELECT x.n, ${EVENT_COLUMNS.split(", ").map((c) => `c.${c}`).join(", ")} FROM message_erasures x
       JOIN memberships m ON m.group_id = x.group_id AND m.user_id = $2 AND m.status = 'ACTIVE'
       JOIN chat_events c ON c.group_id = x.group_id AND c.seq = x.seq
      WHERE x.group_id = $1 AND x.n > $3 AND x.seq <= $4 ORDER BY x.n`, [groupId, userId, after, through]);
  return { erased: rows.map((r) => ({ ...toEnvelope(r), erasure: true as const })), upTo: rows.at(-1)?.n ?? after };
}

/** Also in a chat that has since been closed or blocked. Both people's open apps get the message again, without its words. */
export async function eraseDirectMessage(pool: Pool, userId: string, chatId: string, messageId: string): Promise<DirectMessage> {
  requireUser(userId);
  const chat = requireId(chatId);
  const message = requireId(messageId);
  return announcing(pool, async (client, emit) => {
    const { rows } = await client.query<MessageRow & { client_key: string; other: string }>(
      `SELECT ${MESSAGE_COLUMNS.split(", ").map((c) => `m.${c}`).join(", ")}, m.client_key, CASE WHEN c.a = $1 THEN c.b ELSE c.a END AS other
         FROM direct_messages m JOIN direct_chats c ON c.id = m.chat_id
        WHERE m.id = $3 AND m.chat_id = $2 AND m.sender = $1 FOR UPDATE OF m`,
      [userId, chat, message]);
    const found = rows[0];
    if (!found) throw notFound();
    if (found.erased_at) return toMessage(found);

    await nameEraser(client, userId);
    const erased = await client.query<MessageRow>(
      `UPDATE direct_messages SET body = $2, erased_at = now() WHERE id = $1 RETURNING ${MESSAGE_COLUMNS}`, [message, ERASED_TEXT]);
    await forgetReply(client, userId, found.client_key);
    const result = toMessage(erased.rows[0]!);
    emit.message(userId, result);
    emit.message(found.other, result);
    return result;
  });
}
