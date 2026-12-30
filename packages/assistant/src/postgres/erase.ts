/**
 * Erasing what Sync kept. The reads already refuse it; this removes it. The API calls `eraseEnded` after somebody leaves
 * or is removed and `eraseRemovedMessages` after a message is erased, both after that has committed and never as part of
 * it. `eraseLeftovers` is the daily job and catches whatever those calls missed. Only ids are recorded.
 */
import { write, type Database, type Queryable } from "./db.ts";

type Cause = "PERSON" | "LEFT" | "MESSAGE" | "EXPIRED" | "INCIDENT";

/** Empties turns: the id, time and cost stay, the words go. An open one is stopped. */
export async function eraseTurns(client: Queryable, cause: Cause, where: string, values: unknown[]): Promise<number> {
  const { rowCount } = await client.query(
    `WITH gone AS (
       UPDATE ai_turns t SET question = NULL, answer = NULL, erased_at = statement_timestamp(),
              state = CASE WHEN t.state IN ('QUEUED', 'RUNNING') THEN 'STOPPED' ELSE t.state END
        WHERE t.erased_at IS NULL AND (${where}) RETURNING t.id)
     INSERT INTO ai_erasures (table_name, row_id, cause) SELECT 'ai_turns', id, '${cause}' FROM gone`, values);
  if (rowCount) await client.query("DELETE FROM ai_turn_wishes WHERE turn_id IN (SELECT id FROM ai_turns WHERE erased_at IS NOT NULL)");
  return rowCount ?? 0;
}

export async function eraseWishes(client: Queryable, cause: Cause, where: string, values: unknown[]): Promise<number> {
  const { rowCount } = await client.query(
    `WITH gone AS (DELETE FROM ai_wishes w WHERE ${where} RETURNING w.id)
     INSERT INTO ai_erasures (table_name, row_id, cause) SELECT 'ai_wishes', id, '${cause}' FROM gone`, values);
  return rowCount ?? 0;
}

/** A mark is emptied, not removed, so that older words do not bring it back. */
const withdrawMarks = (client: Queryable, where: string, values: unknown[]) => client.query(
  `UPDATE ai_marks k SET bps = NULL, revision = revision + 1, set_at = statement_timestamp(), moved = false WHERE k.bps IS NOT NULL AND ${where}`, values);

/**
 * Everything kept for a membership that has ended: all of it while the person is out, and after they came back whatever
 * is older than their return. Their group answers stay for the others to see.
 */
export async function ended(client: Queryable, groupId: string | null, userId: string | null): Promise<void> {
  const over = (group: string, person: string, at: string) => `EXISTS (SELECT 1 FROM memberships m
    WHERE m.group_id = ${group} AND m.user_id = ${person} AND (m.status = 'LEFT' OR ${at} < m.joined_at)
      AND ($1::uuid IS NULL OR m.group_id = $1) AND ($2::uuid IS NULL OR m.user_id = $2))`;
  const values = [groupId, userId];
  await client.query(
    `UPDATE ai_consents c SET revoked_at = statement_timestamp() WHERE c.revoked_at IS NULL AND ${over("c.group_id", "c.user_id", "c.granted_at")}`, values);
  await client.query(
    `UPDATE ai_turns t SET state = 'STOPPED', reason = 'STOPPED', ended_at = statement_timestamp()
      WHERE t.state IN ('QUEUED', 'RUNNING') AND ${over("t.group_id", "t.asker", "t.created_at")}`, values);
  await eraseTurns(client, "LEFT", `t.kind <> 'GROUP' AND ${over("t.group_id", "t.asker", "t.created_at")}`, values);
  await eraseWishes(client, "LEFT", over("w.group_id", "w.owner_user_id", "w.created_at"), values);
  await client.query(`DELETE FROM ai_marks k WHERE ${over("k.group_id", "k.user_id", "k.set_at")}`, values);
  await client.query(
    `WITH gone AS (DELETE FROM preferences p WHERE ${over("p.group_id", "p.user_id", "p.created_at")} RETURNING p.user_id)
     INSERT INTO ai_erasures (table_name, row_id, cause) SELECT 'preferences', user_id, 'LEFT' FROM gone`, values);
}

/** The turns that read such a message or were asked with it, `t` being the turn and `r` what it read. */
export const readMessage = (read: string, asked: string): string =>
  `t.id IN (SELECT r.turn_id FROM ai_turn_reads r WHERE r.kind IN ('QUESTION', 'MESSAGE') AND ${read}) OR ${asked}`;

/** Copies of erased messages: every answer that read one, and every wish made from one. */
export async function removedMessages(client: Queryable, messageId: string | null): Promise<void> {
  const removed = "e.payload ? 'erased' AND ($1::uuid IS NULL OR e.id = $1)";
  await eraseTurns(client, "MESSAGE", readMessage(`r.ref IN (SELECT e.id FROM chat_events e WHERE ${removed})`,
    `t.question_event IN (SELECT e.id FROM chat_events e WHERE ${removed})`), [messageId]);
  await eraseWishes(client, "MESSAGE", `w.source_event IN (SELECT e.id FROM chat_events e WHERE ${removed})`, [messageId]);
  await client.query(`DELETE FROM ai_turn_wishes WHERE message_id IN (SELECT e.id FROM chat_events e WHERE ${removed})`, [messageId]);
  await withdrawMarks(client, `k.source_event IN (SELECT e.id FROM chat_events e WHERE ${removed})`, [messageId]);
}

/**
 * Every wish and talk of this person, in every group and in private. Also what closing their account calls, in its own
 * transaction: whatever more is kept about a person is cleared here.
 */
export async function forgetPerson(client: Queryable, userId: string): Promise<void> {
  await eraseTurns(client, "PERSON", "t.asker = $1", [userId]);
  await eraseWishes(client, "PERSON", "w.owner_user_id = $1", [userId]);
  await client.query("DELETE FROM ai_turn_wishes WHERE message_id IN (SELECT id FROM chat_events WHERE actor = $1::uuid::text)", [userId]);
  await withdrawMarks(client, "k.user_id = $1", [userId]);
}

export function createErasing(db: Database) {
  const run = (work: (client: Queryable) => Promise<unknown>): Promise<void> =>
    write(db, async (client) => { await work(client); }, { lock: "ai-erase", waitMs: 5_000 });
  return {
    eraseEnded: (groupId: string, userId: string) => run((client) => ended(client, groupId, userId)),
    eraseRemovedMessages: (messageId: string) => run((client) => removedMessages(client, messageId)),

    eraseLeftovers: () => run(async (client) => {
      await ended(client, null, null);
      await removedMessages(client, null);
      await eraseTurns(client, "EXPIRED", "t.expires_at <= statement_timestamp()", []);
      // A suggestion goes when it ends; a confirmed wish waits a month more for an answer to "Still true?".
      await eraseWishes(client, "EXPIRED",
        "w.expires_at <= statement_timestamp() - CASE w.state WHEN 'CONFIRMED' THEN interval '30 days' ELSE interval '0' END", []);
    }),

    /** One talk, by its asker. */
    forgetTurn: (userId: string, turnId: string) => run((client) => eraseTurns(client, "PERSON", "t.id = $1 AND t.asker = $2", [turnId, userId])),

    /** Every wish and talk of this person, in every group and in private. Their yes stays as it is. */
    forgetEverything: (userId: string) => run((client) => forgetPerson(client, userId)),
  };
}
export type Erasing = ReturnType<typeof createErasing>;
