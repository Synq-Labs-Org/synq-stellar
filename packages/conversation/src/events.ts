import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { Refusal } from "@sync-stellar/domain";
import type { EventEnvelope, EventKind } from "@sync-stellar/plugin-sdk";
import { groupNotFound, requireGroupId, requireUser, transaction } from "./db.ts";

export const NOTIFY_CHANNEL = "sync_chat_events";

const EVENT_KINDS = [
  "MESSAGE", "MEMBER_JOINED", "PREFERENCES_EXTRACTED", "PREFERENCES_CONFIRMED", "CONFLICT_DETECTED", "MANDATE_PROPOSED",
  "MANDATE_APPROVED", "MANDATE_ACTIVE", "MANDATE_PAUSED", "AGENT_REVOKED", "FUNDING_STATE", "SHARES_CREDITED",
  "OBSERVATION_REFRESHED", "PLAN_PROPOSED", "PLAN_DENIED", "TX_STATE", "REDEEM_STATE", "RISK_ALERT",
] as const satisfies readonly EventKind[];

/** A card about money or authority exists once per group and key, whichever member the producer was acting for. */
const ONE_PER_GROUP: readonly string[] = [
  "MANDATE_PROPOSED", "MANDATE_APPROVED", "MANDATE_ACTIVE", "MANDATE_PAUSED", "AGENT_REVOKED", "FUNDING_STATE", "SHARES_CREDITED",
  "PLAN_PROPOSED", "PLAN_DENIED", "TX_STATE", "REDEEM_STATE", "RISK_ALERT",
];

const clientKeySchema = z.string().min(1).max(128);
const messageSchema = z.strictObject({ clientKey: clientKeySchema, text: z.string().min(1).max(4000) });
const appendSchema = z.strictObject({
  kind: z.enum(EVENT_KINDS),
  payload: z.json(),
  clientKey: clientKeySchema.optional(),
  correlationId: z.string().min(1).max(128).optional(),
});
export type AppendInput = z.input<typeof appendSchema>;

export interface EventRow {
  id: string; group_id: string; seq: string; kind: EventKind; actor: string; correlation_id: string | null;
  payload: unknown; occurred_at: Date;
}

export const EVENT_COLUMNS = "id, group_id, seq, kind, actor, correlation_id, payload, occurred_at";
const COLUMNS = EVENT_COLUMNS;

export function toEnvelope(row: EventRow): EventEnvelope {
  return {
    schemaVersion: 1, id: row.id, groupId: row.group_id, seq: row.seq, actor: row.actor, kind: row.kind,
    occurredAt: row.occurred_at.toISOString(), correlationId: row.correlation_id, visibility: "GROUP", payload: row.payload,
  };
}

/**
 * Appends inside the caller's transaction. The sequence number comes from an UPDATE of the group row, which also checks
 * membership. The row lock is held until commit, so numbers are gapless and become visible in order: a reader that has
 * seen seq N can never later find a new event below N.
 */
export async function insertEvent(client: PoolClient, userId: string, groupId: string, input: AppendInput): Promise<EventEnvelope> {
  const parsed = appendSchema.safeParse(input);
  if (!parsed.success) throw new Refusal("EVENT_INVALID");
  const { kind, payload, clientKey, correlationId } = parsed.data;

  await client.query("SAVEPOINT append_event");
  // Held first, so that the membership is read after anybody leaving or being removed has finished.
  await client.query("SELECT 1 FROM groups WHERE id = $1 FOR NO KEY UPDATE", [groupId]);
  const allocated = await client.query<{ seq: string }>(
    `UPDATE groups SET next_seq = next_seq + 1
      WHERE id = $1 AND EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = $1 AND m.user_id = $2 AND m.status = 'ACTIVE')
      RETURNING next_seq - 1 AS seq`,
    [groupId, userId],
  );
  const seq = allocated.rows[0]?.seq;
  if (seq === undefined) throw groupNotFound();

  if (clientKey !== undefined) {
    const existing = await client.query<EventRow & { same: boolean }>(
      `SELECT ${COLUMNS}, (kind = $4 AND payload = $5::jsonb) AS same FROM chat_events
        WHERE group_id = $1 AND client_key = $3 AND (actor = $2 OR (kind = $4 AND $4 = ANY($6))) ORDER BY seq LIMIT 1`,
      [groupId, userId, clientKey, kind, JSON.stringify(payload), ONE_PER_GROUP],
    );
    const row = existing.rows[0];
    if (row) {
      // The same message sent again after its words were erased: it stays erased, and nothing is written a second time.
      const erased = kind === "MESSAGE" && row.kind === "MESSAGE" && (row.payload as { erased?: boolean }).erased === true;
      if (!row.same && !erased) throw new Refusal("IDEMPOTENCY_CONFLICT");
      await client.query("ROLLBACK TO SAVEPOINT append_event");
      return toEnvelope(row);
    }
  }

  const inserted = await client.query<EventRow>(
    `INSERT INTO chat_events (id, group_id, seq, kind, actor, correlation_id, payload, client_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) RETURNING ${COLUMNS}`,
    [randomUUID(), groupId, seq, kind, userId, correlationId ?? null, JSON.stringify(payload), clientKey ?? null],
  );
  await client.query("SELECT pg_notify($1, $2)", [NOTIFY_CHANNEL, groupId]);
  return toEnvelope(inserted.rows[0]!);
}

/**
 * A line the system itself writes, such as who left. It is a MESSAGE, which every app already knows how to read. The
 * caller has already decided that it may be written and holds the group's row.
 */
export async function insertNotice(client: PoolClient, groupId: string, payload: { text: string; notice: "LEFT" | "REMOVED"; userId: string; byUserId?: string }): Promise<void> {
  const allocated = await client.query<{ seq: string }>("UPDATE groups SET next_seq = next_seq + 1 WHERE id = $1 RETURNING next_seq - 1 AS seq", [groupId]);
  await client.query("INSERT INTO chat_events (id, group_id, seq, kind, actor, payload) VALUES ($1, $2, $3, 'MESSAGE', 'system', $4::jsonb)",
    [randomUUID(), groupId, allocated.rows[0]!.seq, JSON.stringify(payload)]);
  await client.query("SELECT pg_notify($1, $2)", [NOTIFY_CHANNEL, groupId]);
}

/**
 * Appends a typed card or state event. For server code only: the HTTP layer must never let a client choose `kind`,
 * and only `postMessage` should be reachable with client-supplied content.
 */
export async function appendEvent(pool: Pool, userId: string, groupId: string, input: AppendInput): Promise<EventEnvelope> {
  requireUser(userId); requireGroupId(groupId);
  return transaction(pool, (client) => insertEvent(client, userId, groupId, input));
}

export async function postMessage(pool: Pool, userId: string, groupId: string, input: { clientKey: string; text: string }): Promise<EventEnvelope> {
  requireUser(userId); requireGroupId(groupId);
  const parsed = messageSchema.safeParse(input);
  if (!parsed.success) throw new Refusal("MESSAGE_INVALID");
  return appendEvent(pool, userId, groupId, { kind: "MESSAGE", payload: { text: parsed.data.text }, clientKey: parsed.data.clientKey });
}

export interface EventPage {
  readonly events: EventEnvelope[];
  /** Pass back as `after`. Unchanged when the page is empty. */
  readonly cursor: string;
}

export function parseCursor(after: string): string {
  if (!/^(0|[1-9][0-9]{0,17})$/.test(after)) throw new Refusal("CURSOR_INVALID");
  return after;
}

/** Replay after a cursor. Membership is part of the same statement that reads the events. */
export async function readEvents(pool: Pool, userId: string, groupId: string, options: { after?: string; limit?: number } = {}): Promise<EventPage> {
  requireUser(userId); requireGroupId(groupId);
  const after = parseCursor(options.after ?? "0");
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Refusal("LIMIT_INVALID");
  const result = await pool.query<EventRow | (Omit<EventRow, "id"> & { id: null })>(
    `SELECT e.* FROM memberships m
       LEFT JOIN LATERAL (SELECT ${COLUMNS} FROM chat_events WHERE group_id = m.group_id AND seq > $3 ORDER BY seq LIMIT $4) e ON true
      WHERE m.group_id = $1 AND m.user_id = $2 AND m.status = 'ACTIVE'
      ORDER BY e.seq`,
    [groupId, userId, after, limit],
  );
  if (result.rows.length === 0) throw groupNotFound();
  const events = result.rows.filter((row): row is EventRow => row.id !== null).map(toEnvelope);
  return { events, cursor: events.at(-1)?.seq ?? after };
}
