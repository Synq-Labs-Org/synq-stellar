/** One chat per pair of contacts. It is not a group: no group, money, agent or preference code reads these tables. */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { Refusal } from "@sync-stellar/domain";
import { requireUser } from "./db.ts";
import { parseCursor } from "./events.ts";
import { announcing, MESSAGE_COLUMNS, pageLimit, toMessage, type DirectMessage, type MessageRow } from "./member-events.ts";
import { areContacts, lockPair, notFound, requireId } from "./people.ts";

const textSchema = z.string().min(1).max(4000);
const COLUMNS = MESSAGE_COLUMNS;

/** The other side of the caller's own chat. */
async function partner(db: Pick<Pool, "query">, userId: string, chatId: string): Promise<string> {
  const { rows } = await db.query<{ other: string }>(
    "SELECT CASE WHEN a = $2 THEN b ELSE a END AS other FROM direct_chats WHERE id = $1 AND $2 IN (a, b)", [chatId, userId]);
  if (!rows[0]) throw notFound();
  return rows[0].other;
}

export async function postDirectMessage(pool: Pool, userId: string, chatId: string, input: { clientKey: string; text: string }): Promise<DirectMessage> {
  requireUser(userId);
  const chat = requireId(chatId);
  const text = textSchema.safeParse(input.text);
  if (!text.success) throw new Refusal("MESSAGE_INVALID");
  return announcing(pool, async (client, emit) => {
    const other = await partner(client, userId, chat);
    // The contact check and the insert are one transaction under the pair's lock: a block cannot fall between them.
    await lockPair(client, userId, other);
    const existing = await client.query<MessageRow>(
      `SELECT ${COLUMNS} FROM direct_messages WHERE chat_id = $1 AND sender = $2 AND client_key = $3`, [chat, userId, input.clientKey]);
    if (existing.rows[0]) {
      // Sent again after its words were erased: it stays erased.
      if (existing.rows[0].body !== text.data && !existing.rows[0].erased_at) throw new Refusal("IDEMPOTENCY_CONFLICT");
      return toMessage(existing.rows[0]);
    }
    if (!(await areContacts(client, userId, other))) throw new Refusal("CANNOT_MESSAGE");
    const allocated = await client.query<{ seq: string }>("UPDATE direct_chats SET next_seq = next_seq + 1 WHERE id = $1 RETURNING next_seq - 1 AS seq", [chat]);
    const inserted = await client.query<MessageRow>(
      `INSERT INTO direct_messages (chat_id, seq, id, sender, body, client_key) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLUMNS}`,
      [chat, allocated.rows[0]!.seq, randomUUID(), userId, text.data, input.clientKey]);
    const message = toMessage(inserted.rows[0]!);
    emit.message(userId, message);
    emit.message(other, message);
    return message;
  });
}

export async function readDirectMessages(pool: Pool, userId: string, chatId: string, options: { after?: string; limit?: number } = {}) {
  requireUser(userId);
  const chat = requireId(chatId);
  const after = parseCursor(options.after ?? "0");
  const other = await partner(pool, userId, chat);
  const { rows } = await pool.query<MessageRow>(
    `SELECT ${COLUMNS} FROM direct_messages WHERE chat_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`, [chat, after, pageLimit(options.limit)]);
  const messages = rows.map(toMessage);
  return { messages, cursor: messages.at(-1)?.seq ?? after, open: await areContacts(pool, userId, other) };
}

export async function markChatRead(pool: Pool, userId: string, chatId: string, seq: string): Promise<void> {
  requireUser(userId);
  const chat = requireId(chatId);
  const upTo = parseCursor(seq);
  await announcing(pool, async (client, emit) => {
    await partner(client, userId, chat);
    const moved = await client.query(
      `UPDATE direct_chats SET read_a = CASE WHEN a = $2 THEN least($3, next_seq - 1) ELSE read_a END,
                               read_b = CASE WHEN b = $2 THEN least($3, next_seq - 1) ELSE read_b END
        WHERE id = $1 AND least($3, next_seq - 1) > CASE WHEN a = $2 THEN read_a ELSE read_b END`, [chat, userId, upTo]);
    if (moved.rowCount) emit.changed(userId);
  });
}
