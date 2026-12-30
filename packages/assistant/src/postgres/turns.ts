/**
 * Turns: made after the chat message is saved, taken one at a time, ended once. A turn that could not be made is no
 * turn: the caller never fails chat over it, and the page offers to ask again.
 */
import { randomUUID } from "node:crypto";
import {
  LIMITS, shownAnswerSchema, TURN_LIMITS, type ReasonCode, type ShownAnswer, type TurnKind, type TurnState,
} from "../shapes/index.ts";
import { boundTo, write, type Database, type Queryable, type TextCipher } from "./db.ts";
import type { CatchUpWindow } from "./reads.ts";

export interface MadeTurn { readonly id: string; readonly state: TurnState; readonly reason: ReasonCode | null }
export interface ClaimedTurn { readonly id: string; readonly kind: TurnKind; readonly groupId: string | null; readonly asker: string; readonly deadlineAt: Date }
export interface TurnView {
  readonly id: string;
  readonly kind: TurnKind;
  readonly asker: string;
  readonly questionEvent: string | null;
  /** The asker's own, and only for a private turn. */
  readonly question: string | null;
  readonly state: TurnState;
  readonly reason: ReasonCode | null;
  readonly answer: ShownAnswer | null;
  readonly wrong: { readonly by: string; readonly at: Date } | null;
  readonly createdAt: Date;
}

interface NewTurn {
  readonly id: string;
  readonly kind: TurnKind;
  readonly groupId: string | null;
  readonly asker: string;
  readonly clientKey: string;
  readonly questionEvent: string | null;
  readonly question: string | null;
  readonly window: CatchUpWindow | null;
}

/** An answer our own code made, for its asker alone. `messageId`: the chat message it answers, when there is one. */
export interface CodeAnswer {
  readonly userId: string;
  readonly groupId: string | null;
  readonly clientKey: string;
  readonly messageId: string | null;
  readonly question: string;
  readonly answer: ShownAnswer;
}
/** How a turn ended, with the words it was asked in while they are still there. */
export interface EndedTurn {
  readonly kind: TurnKind;
  readonly asker: string;
  readonly groupId: string | null;
  readonly state: TurnState;
  readonly reason: ReasonCode | null;
  readonly messageId: string | null;
  readonly question: string | null;
  readonly clientKey: string;
}

interface ViewRow {
  id: string; kind: TurnKind; asker: string; group_id: string | null; question_event: string | null; question: string | null;
  state: TurnState; reason: ReasonCode | null; answer: string | null; wrong_by: string | null; wrong_at: Date | null; created_at: Date;
}

/**
 * `question_event` is the chat message a turn answers. An answer our own code made for a message holds it among what it
 * read and not in its own column, so that it never counts as the group's turn for that message: the page still needs it
 * to show the answer under the asker's own message.
 */
/** An answer made from a message that has since been erased is not shown, also before the erasing job has run. */
const VIEW = `t.id, t.kind, t.asker, t.group_id, coalesce(t.question_event,
  (SELECT q.ref FROM ai_turn_reads q WHERE q.turn_id = t.id AND q.kind = 'QUESTION' LIMIT 1)) AS question_event, t.state, t.reason, t.wrong_by, t.wrong_at, t.created_at,
  CASE WHEN gone.yes THEN NULL ELSE t.question END AS question, CASE WHEN gone.yes THEN NULL ELSE t.answer END AS answer`;
const GONE = `CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM ai_turn_reads r JOIN chat_events e ON e.id = r.ref
  WHERE r.turn_id = t.id AND r.kind IN ('QUESTION', 'MESSAGE') AND e.payload ? 'erased') AS yes) gone`;

/** How long a claim or an end may wait behind other turns. */
const WORKER_WAIT_MS = 5_000;

export function createTurns(db: Database, cipher: TextCipher) {
  /**
   * One statement tests member, switches and the operator's allowance, and makes the turn only if there is none yet.
   * Past the limit of open turns it is made already refused. Null: not taken, for whatever reason. Questions the group
   * sees and those only their asker sees are counted apart, and only the former towards the group's limit.
   */
  const make = (turn: NewTurn): Promise<MadeTurn | null> => write(db, async (client) => {
        await client.query(
          `INSERT INTO ai_turns (id, kind, group_id, asker, client_key, question_event, question, catch_window, state, reason)
           SELECT $1, $2, $3::uuid, $4::uuid, $5, $6::uuid, $7, $8, CASE WHEN full_up THEN 'REFUSED' ELSE 'QUEUED' END,
                  CASE WHEN full_up THEN 'TOO_MANY_OPEN' END
             FROM (SELECT (SELECT count(*) FROM ai_turns WHERE asker = $4 AND (kind = 'GROUP') = ($2 = 'GROUP') AND state IN ('QUEUED', 'RUNNING')) >= $9
                       OR ($2 = 'GROUP' AND (SELECT count(*) FROM ai_turns WHERE group_id = $3 AND kind = 'GROUP' AND state IN ('QUEUED', 'RUNNING')) >= $10) AS full_up) open
            WHERE ai_may_ask($4, $3)
              AND ($2 IN ('GROUP', 'UNDERSTAND') OR EXISTS (SELECT 1 FROM ai_person_on p WHERE p.user_id = $4))
              AND ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM ai_readable_messages r WHERE r.id = $6))
              AND ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM chat_events e JOIN memberships m ON m.group_id = e.group_id AND m.user_id = $4
                    WHERE e.id = $6 AND e.group_id = $3 AND e.actor = $4::text AND e.kind = 'MESSAGE' AND NOT (e.payload ? 'erased')
                      AND e.occurred_at >= m.joined_at))
           ON CONFLICT DO NOTHING`,
          [turn.id, turn.kind, turn.groupId, turn.asker, turn.clientKey, turn.questionEvent, turn.question, turn.window,
            LIMITS.openTurnsPerPerson, LIMITS.openTurnsPerGroup]);
        const { rows } = await client.query<{ id: string; state: TurnState; reason: ReasonCode | null }>(
          `SELECT id, state, reason FROM ai_turns WHERE asker = $1 AND
             ((kind = $2 AND group_id IS NOT DISTINCT FROM $3::uuid AND client_key = $4) OR question_event = $5::uuid)`,
          [turn.asker, turn.kind, turn.groupId, turn.clientKey, turn.questionEvent]);
        return rows[0] ?? null;
      }, { lock: "ai-open", waitMs: 500 });

  /** `where` is one of the fixed texts below and takes its values from $3 on. */
  const end = async (client: Queryable, state: "FAILED" | "STOPPED" | "REFUSED", reason: ReasonCode, where: string, values: unknown[]): Promise<number> =>
    (await client.query(`UPDATE ai_turns SET state = $1, reason = $2, ended_at = statement_timestamp() WHERE ${where}`, [state, reason, ...values])).rowCount ?? 0;

  /** Turns that waited too long, ran past their time, or may no longer run. */
  const endOverdue = async (client: Queryable): Promise<void> => {
    await end(client, "FAILED", "TIMED_OUT", "state = 'RUNNING' AND deadline_at <= statement_timestamp()", []);
    await end(client, "FAILED", "EXPIRED", "state = 'QUEUED' AND created_at < statement_timestamp() - make_interval(secs => $3)", [LIMITS.queueMs / 1000]);
    await end(client, "STOPPED", "STOPPED", "state = 'QUEUED' AND NOT ai_may_ask(asker, group_id)", []);
  };

  const view = (row: ViewRow): TurnView => {
    const read = (value: string) => (row.kind === "GROUP" ? value : cipher.open(value, row.id, boundTo("ai_turns", row.asker, row.group_id)));
    return {
      id: row.id, kind: row.kind, asker: row.asker, questionEvent: row.question_event, state: row.state, reason: row.reason,
      question: row.question === null ? null : read(row.question),
      answer: row.answer === null ? null : shownAnswerSchema.parse(JSON.parse(read(row.answer))),
      wrong: row.wrong_by === null ? null : { by: row.wrong_by, at: row.wrong_at! },
      createdAt: row.created_at,
    };
  };

  return {
    /**
     * For the message the asker has just posted, and again if the same message arrives again. Null when it may make none.
     * It rejects when the database was too busy: nobody is waiting for this, so the caller has to try again.
     */
    forMessage: (input: { userId: string; groupId: string; messageId: string }) => make({
      id: randomUUID(), kind: "GROUP", groupId: input.groupId, asker: input.userId, clientKey: input.messageId,
      questionEvent: input.messageId, question: null, window: null,
    }),

    /** A question seen only by the asker, perhaps about one group. */
    async askPrivately(input: { userId: string; groupId: string | null; clientKey: string; question: string }): Promise<MadeTurn | null> {
      if (input.question.length === 0 || input.question.length > LIMITS.questionLetters) return null;
      const id = randomUUID();
      return make({
        id, kind: "PRIVATE", groupId: input.groupId, asker: input.userId, clientKey: input.clientKey, questionEvent: null,
        question: cipher.seal(input.question, id, boundTo("ai_turns", input.userId, input.groupId)), window: null,
      }).catch(() => null);
    },

    /**
     * Saved as a private turn that is already done, so it asks nothing of the switches, the yes or the limits, is never
     * in a queue and is told to nobody else. Only membership is asked for. Erasing the message erases it too.
     */
    async answerByCode(input: CodeAnswer): Promise<MadeTurn | null> {
      const id = randomUUID();
      const bound = boundTo("ai_turns", input.userId, input.groupId);
      const answer = JSON.stringify(shownAnswerSchema.parse(input.answer));
      return write(db, async (client) => {
        const made = await client.query(
          `INSERT INTO ai_turns (id, kind, group_id, asker, client_key, question, answer, state, ended_at)
           SELECT $1, 'PRIVATE', $2::uuid, $3::uuid, $4, $5, $6, 'DONE', statement_timestamp()
            WHERE $2::uuid IS NULL OR EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = $2 AND m.user_id = $3 AND m.status = 'ACTIVE')
           ON CONFLICT DO NOTHING`,
          [id, input.groupId, input.userId, input.clientKey, cipher.seal(input.question.slice(0, LIMITS.questionLetters), id, bound),
            cipher.seal(answer, id, bound)]);
        if (made.rowCount === 1 && input.messageId !== null) {
          await client.query("INSERT INTO ai_turn_reads (turn_id, kind, ref) VALUES ($1, 'QUESTION', $2)", [id, input.messageId]);
        }
        const { rows } = await client.query<{ id: string; state: TurnState; reason: ReasonCode | null }>(
          "SELECT id, state, reason FROM ai_turns WHERE asker = $1 AND kind = 'PRIVATE' AND group_id IS NOT DISTINCT FROM $2::uuid AND client_key = $3",
          [input.userId, input.groupId, input.clientKey]);
        return rows[0] ?? null;
      });
    },

    async ended(turnId: string): Promise<EndedTurn | null> {
      const { rows } = await db.query<ViewRow & { client_key: string }>(`SELECT ${VIEW}, t.client_key FROM ai_turns t ${GONE} WHERE t.id = $1`, [turnId]);
      const row = rows[0];
      if (!row) return null;
      const turn = view(row);
      return {
        kind: turn.kind, asker: turn.asker, groupId: row.group_id, state: turn.state, reason: turn.reason ?? turn.answer?.reason ?? null,
        messageId: turn.questionEvent, question: turn.question, clientKey: row.client_key,
      };
    },

    catchMeUp: (input: { userId: string; groupId: string; clientKey: string; window: CatchUpWindow }) => make({
      id: randomUUID(), kind: "CATCH_UP", groupId: input.groupId, asker: input.userId, clientKey: input.clientKey,
      questionEvent: null, question: null, window: input.window,
    }).catch(() => null),

    understand: (input: { userId: string; groupId: string; clientKey: string }) => make({
      id: randomUUID(), kind: "UNDERSTAND", groupId: input.groupId, asker: input.userId, clientKey: input.clientKey,
      questionEvent: null, question: null, window: null,
    }).catch(() => null),

    /**
     * The oldest waiting turn whose place is free: the asker's for that sort of question, and for a group one, the group's.
     * With `sort`, only questions the group sees, or only those their asker alone sees, so that a place kept for one
     * sort can never be taken by the other.
     */
    claim: (owner: string, sort?: "GROUP" | "PRIVATE"): Promise<ClaimedTurn | null> => write(db, async (client) => {
      await endOverdue(client);
      const times = JSON.stringify(Object.fromEntries(Object.entries(TURN_LIMITS).map(([kind, limits]) => [kind, limits.timeMs])));
      const { rows } = await client.query<{ id: string; kind: TurnKind; group_id: string | null; asker: string; deadline_at: Date }>(
        `UPDATE ai_turns SET state = 'RUNNING', owner = $1, deadline_at = statement_timestamp() + ($2::jsonb->>kind)::int * interval '1 millisecond'
          WHERE id = (SELECT q.id FROM ai_turns q WHERE q.state = 'QUEUED'
              AND ($3::boolean IS NULL OR (q.kind = 'GROUP') = $3)
              AND NOT EXISTS (SELECT 1 FROM ai_turns r WHERE r.state = 'RUNNING' AND r.asker = q.asker AND (r.kind = 'GROUP') = (q.kind = 'GROUP'))
              AND NOT (q.kind = 'GROUP' AND EXISTS (SELECT 1 FROM ai_turns r WHERE r.state = 'RUNNING' AND r.kind = 'GROUP' AND r.group_id = q.group_id))
            ORDER BY q.created_at, q.id LIMIT 1 FOR UPDATE SKIP LOCKED)
         RETURNING id, kind, group_id, asker, deadline_at`,
        [owner, times, sort === undefined ? null : sort === "GROUP"]);
      const row = rows[0];
      return row ? { id: row.id, kind: row.kind, groupId: row.group_id, asker: row.asker, deadlineAt: row.deadline_at } : null;
    }, { lock: "ai-claim", waitMs: WORKER_WAIT_MS }),

    /**
     * Saves the checked answer if the turn is still open and everything it read may still be read. An `UNDERSTAND` turn
     * has no answer.
     */
    finish: (turnId: string, answer: ShownAnswer | null): Promise<"DONE" | "SOURCE_GONE" | "CLOSED"> => write(db, async (client) => {
      const { rows } = await client.query<{ kind: TurnKind; asker: string; group_id: string | null }>(
        "SELECT kind, asker, group_id FROM ai_turns WHERE id = $1 FOR UPDATE", [turnId]);
      const turn = rows[0];
      if (!turn) return "CLOSED";
      let stored = answer === null ? null : JSON.stringify(shownAnswerSchema.parse(answer));
      if (stored !== null && turn.kind !== "GROUP") stored = cipher.seal(stored, turnId, boundTo("ai_turns", turn.asker, turn.group_id));
      const ended = (await client.query<{ r: "DONE" | "SOURCE_GONE" | "CLOSED" }>("SELECT ai_finish($1, $2) AS r", [turnId, stored])).rows[0]!.r;
      // Only the model's own answer is ever talk for a later turn.
      if (ended === "DONE" && answer !== null && !answer.noAi) await client.query("UPDATE ai_turns SET by_model = true WHERE id = $1", [turnId]);
      return ended;
    }),

    /** Ends a running turn that will have no answer. False when something else ended it first. */
    fail: (turnId: string, state: "FAILED" | "STOPPED" | "REFUSED", reason: ReasonCode): Promise<boolean> =>
      write(db, async (client) => (await end(client, state, reason, "id = $3 AND state = 'RUNNING'", [turnId])) === 1),

    /** The asker's own stop. */
    cancel: (userId: string, turnId: string): Promise<boolean> => write(db, async (client) =>
      (await end(client, "STOPPED", "STOPPED", "id = $3 AND asker = $4 AND state IN ('QUEUED', 'RUNNING')", [turnId, userId])) === 1),

    endOverdue: (): Promise<void> => write(db, endOverdue),

    /** At the start of the API: what this process was running when it stopped. Never run again. */
    endInterrupted: (owner: string): Promise<number> =>
      write(db, (client) => end(client, "FAILED", "INTERRUPTED", "state = 'RUNNING' AND owner = $3", [owner])),

    /** "That's wrong": the answer stays and says who said so. */
    async markWrong(userId: string, turnId: string): Promise<boolean> {
      return write(db, async (client) => (await client.query(
        `UPDATE ai_turns t SET wrong_by = $1, wrong_at = statement_timestamp()
          WHERE t.id = $2 AND t.wrong_at IS NULL AND t.state = 'DONE'
            AND CASE WHEN t.kind = 'GROUP' THEN EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = t.group_id AND m.user_id = $1 AND m.status = 'ACTIVE')
                     ELSE t.asker = $1 END`, [userId, turnId])).rowCount === 1);
    },

    /** The group questions among these chat messages, for a member. Membership is part of the same statement. */
    async forMessages(userId: string, groupId: string, messageIds: readonly string[]): Promise<TurnView[]> {
      const { rows } = await db.query<ViewRow>(
        `SELECT ${VIEW} FROM ai_turns t ${GONE}
           JOIN memberships m ON m.group_id = t.group_id AND m.user_id = $1 AND m.status = 'ACTIVE'
          WHERE t.group_id = $2 AND t.question_event = ANY($3::uuid[]) ORDER BY t.created_at, t.id`,
        [userId, groupId, messageIds]);
      return rows.map(view);
    },

    /**
     * A finished answer about a group that this person may see now: a group question's for its members, any other for
     * its asker alone, and only while they are a member.
     */
    async seen(userId: string, turnId: string): Promise<{ readonly groupId: string; readonly answer: ShownAnswer } | null> {
      const { rows } = await db.query<ViewRow>(
        `SELECT ${VIEW} FROM ai_turns t ${GONE}
           JOIN memberships m ON m.group_id = t.group_id AND m.user_id = $1 AND m.status = 'ACTIVE'
          WHERE t.id = $2 AND t.state = 'DONE' AND t.erased_at IS NULL AND (t.kind = 'GROUP' OR (t.asker = $1 AND m.joined_at <= t.created_at))`,
        [userId, turnId]);
      const row = rows[0];
      // Only the answer is opened: the question is nothing this needs.
      const answer = row && row.answer !== null ? view({ ...row, question: null }).answer : null;
      return answer ? { groupId: row!.group_id!, answer } : null;
    },

    /**
     * The asker's own private turns. One about a group needs membership now, and was made since they last joined.
     */
    async privateTurns(userId: string, groupId: string | null): Promise<TurnView[]> {
      const { rows } = await db.query<ViewRow>(
        `SELECT ${VIEW} FROM ai_turns t ${GONE}
          WHERE t.asker = $1 AND t.group_id IS NOT DISTINCT FROM $2::uuid AND t.kind IN ('PRIVATE', 'CATCH_UP') AND t.erased_at IS NULL
            AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = $2 AND m.user_id = $1
                   AND m.status = 'ACTIVE' AND m.joined_at <= t.created_at))
          ORDER BY t.created_at DESC, t.id LIMIT 100`,
        [userId, groupId]);
      return rows.map(view);
    },
  };
}
export type Turns = ReturnType<typeof createTurns>;
