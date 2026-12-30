/**
 * Each member's own stream of direct messages and changes, ordered like group events: the sequence number comes from a
 * row that stays locked until commit, so a reader that has seen N never later finds something new below N.
 */
import type { Pool, PoolClient } from "pg";
import { Refusal } from "@sync-stellar/domain";
import { requireUser, transaction } from "./db.ts";
import { NOTIFY_CHANNEL, parseCursor } from "./events.ts";

export interface DirectMessage {
  readonly id: string; readonly chatId: string; readonly seq: string; readonly senderId: string; readonly text: string; readonly sentAt: string;
  /** Its sender took the words back. */
  readonly erased?: true;
}
export interface MemberEvent { readonly seq: string; readonly kind: "MESSAGE" | "CHANGE"; readonly message: DirectMessage | null; readonly occurredAt: string }

export const memberKey = (userId: string): string => `user:${userId}`;

export interface Emit {
  /** Something in the member's own view changed. */
  changed(...userIds: string[]): void;
  message(userId: string, message: DirectMessage): void;
}

/**
 * A transaction that may tell members what it did. Their rows are locked last and in ID order, so that two such
 * transactions cannot wait for each other.
 */
export async function announcing<T>(pool: Pool, work: (client: PoolClient, emit: Emit) => Promise<T>): Promise<T> {
  return transaction(pool, async (client) => {
    const pending = new Map<string, DirectMessage | null>();
    const result = await work(client, {
      changed: (...userIds) => { for (const id of userIds) if (!pending.has(id)) pending.set(id, null); },
      message: (userId, message) => { pending.set(userId, message); },
    });
    for (const userId of [...pending.keys()].sort()) {
      const message = pending.get(userId)!;
      const { rows } = await client.query<{ seq: string }>(
        `INSERT INTO member_streams AS s (user_id, next_seq) VALUES ($1, 2)
         ON CONFLICT (user_id) DO UPDATE SET next_seq = s.next_seq + 1 RETURNING next_seq - 1 AS seq`, [userId]);
      await client.query("INSERT INTO member_events (user_id, seq, kind, chat_id, message_seq) VALUES ($1, $2, $3, $4, $5)",
        [userId, rows[0]!.seq, message ? "MESSAGE" : "CHANGE", message?.chatId ?? null, message?.seq ?? null]);
      await client.query("SELECT pg_notify($1, $2)", [NOTIFY_CHANNEL, memberKey(userId)]);
    }
    return result;
  });
}

export async function memberCursor(pool: Pool, userId: string): Promise<string> {
  const { rows } = await pool.query<{ seq: string }>("SELECT next_seq - 1 AS seq FROM member_streams WHERE user_id = $1", [requireUser(userId)]);
  return rows[0]?.seq ?? "0";
}

export interface MessageRow { id: string; chat_id: string; seq: string; sender: string; body: string; sent_at: Date; erased_at?: Date | null }
export const MESSAGE_COLUMNS = "id, chat_id, seq, sender, body, sent_at, erased_at";
export const toMessage = (r: MessageRow): DirectMessage =>
  ({ id: r.id, chatId: r.chat_id, seq: r.seq, senderId: r.sender, text: r.body, sentAt: r.sent_at.toISOString(), ...(r.erased_at ? { erased: true as const } : {}) });

export function pageLimit(limit = 100): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Refusal("LIMIT_INVALID");
  return limit;
}

/** Only the member's own rows are ever read. */
export async function readMemberEvents(pool: Pool, userId: string, options: { after?: string; limit?: number } = {}): Promise<{ events: MemberEvent[]; cursor: string }> {
  const after = parseCursor(options.after ?? "0");
  const { rows } = await pool.query<{ event_seq: string; kind: "MESSAGE" | "CHANGE"; occurred_at: Date } & Partial<MessageRow>>(
    `SELECT e.seq AS event_seq, e.kind, e.occurred_at, m.id, m.chat_id, m.seq, m.sender, m.body, m.sent_at, m.erased_at
       FROM member_events e LEFT JOIN direct_messages m ON m.chat_id = e.chat_id AND m.seq = e.message_seq
      WHERE e.user_id = $1 AND e.seq > $2 ORDER BY e.seq LIMIT $3`,
    [requireUser(userId), after, pageLimit(options.limit)]);
  // Read after the events: if something was forgotten in between, this says so.
  const forgotten = await pool.query("SELECT 1 FROM member_streams WHERE user_id = $1 AND pruned_to > $2", [userId, after]);
  if (forgotten.rowCount) throw new Refusal("CURSOR_EXPIRED");
  const events = rows.map((r) => ({
    seq: r.event_seq, kind: r.kind, occurredAt: r.occurred_at.toISOString(), message: r.kind === "MESSAGE" ? toMessage(r as MessageRow) : null,
  }));
  return { events, cursor: events.at(-1)?.seq ?? after };
}

