/**
 * The cost of every request to Claude: the worst case is held before it is sent, under one lock, so that two requests
 * can never both take the last room. Sums are by UTC day and month, so a day's pause ends by itself at 00:00 UTC.
 */
import {
  book, firstPassedLimit, heldFor, TURN_LIMITS, type MoneyScope, type Outcome, type ReasonCode, type Role, type TurnKind,
} from "../shapes/index.ts";
import { write, type Database, type Queryable } from "./db.ts";

/** An account younger than this shares the small part of the day's limit that new accounts have together. */
export const NEW_ACCOUNT_DAYS = 7;

const PASSED: Readonly<Record<MoneyScope, ReasonCode>> = {
  QUESTION: "TURN_LIMIT", PERSON_DAY: "BUDGET_PERSON", GROUP_DAY: "BUDGET_GROUP", GROUP_MONTH: "BUDGET_GROUP",
  ALL_DAY: "BUDGET_ALL", ALL_MONTH: "BUDGET_MONTH", NEW_ACCOUNTS_DAY: "BUDGET_NEW_ACCOUNTS", TESTS_MONTH: "BUDGET_MONTH",
};

export type Reserved = { readonly ok: true; readonly callId: string } | { readonly ok: false; readonly code: ReasonCode };

/** What each call holds or cost. */
const COST = "CASE c.state WHEN 'RESERVED' THEN c.reserved ELSE c.spent END";
const DAY = "c.created_at >= date_trunc('day', $5::timestamptz, 'UTC')";

async function settleWith(client: Queryable, callId: string, outcome: Outcome, stopReason: string | null): Promise<boolean> {
  const { rows } = await client.query<{ role: Role }>("SELECT role FROM ai_calls WHERE id = $1 AND state IN ('RESERVED', 'UNCERTAIN') FOR UPDATE", [callId]);
  const row = rows[0];
  if (!row) return false;
  const booked = book(row.role, outcome);
  await client.query(
    "UPDATE ai_calls SET state = $2, spent = $3, usage = $4::jsonb, stop_reason = $5, settled_at = clock_timestamp() WHERE id = $1",
    [callId, booked.state, booked.spent.toString(), outcome.kind === "COUNTED" ? JSON.stringify(outcome.usage) : null, stopReason]);
  return true;
}

export function createBudget(db: Database) {
  return {
    /** `sentBytes` is the size of the request as it will be sent, `standingBytes` of it being the rules and tools. */
    reserve: (turnId: string, sentBytes: number, standingBytes?: number): Promise<Reserved> => write(db, async (client) => {
      const open = await client.query<{ kind: TurnKind; group_id: string | null; asker: string }>("SELECT * FROM ai_open_turn($1)", [turnId]);
      const turn = open.rows[0];
      if (!turn) return { ok: false, code: "STOPPED" };
      const role: Role = turn.kind === "UNDERSTAND" ? "UNDERSTAND" : "TALK";
      const amount = heldFor(role, sentBytes, standingBytes);
      // One timestamp taken after the budget lock is held, used for every limit window and for created_at.
      const at = (await client.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0]!.now;
      const { rows } = await client.query<Record<MoneyScope | "REQUESTS" | "NEW", string>>(
        `SELECT count(*) FILTER (WHERE c.turn_id = $1 AND c.state <> 'RELEASED') AS "REQUESTS",
                coalesce(sum(${COST}) FILTER (WHERE c.turn_id = $1), 0) AS "QUESTION",
                coalesce(sum(${COST}) FILTER (WHERE c.asker = $2 AND ${DAY}), 0) AS "PERSON_DAY",
                coalesce(sum(${COST}) FILTER (WHERE c.group_id = $3 AND ${DAY}), 0) AS "GROUP_DAY",
                coalesce(sum(${COST}) FILTER (WHERE c.group_id = $3), 0) AS "GROUP_MONTH",
                coalesce(sum(${COST}) FILTER (WHERE ${DAY}), 0) AS "ALL_DAY",
                coalesce(sum(${COST}), 0) AS "ALL_MONTH",
                coalesce(sum(${COST}) FILTER (WHERE ${DAY} AND u.created_at > $5::timestamptz - make_interval(days => $4)), 0) AS "NEW_ACCOUNTS_DAY",
                (SELECT count(*) FROM users WHERE id = $2 AND created_at > $5::timestamptz - make_interval(days => $4)) AS "NEW"
           FROM ai_calls c JOIN users u ON u.id = c.asker
          WHERE c.created_at >= date_trunc('month', $5::timestamptz, 'UTC') OR c.turn_id = $1`,
        [turnId, turn.asker, turn.group_id, NEW_ACCOUNT_DAYS, at]);
      const sums = rows[0]!;
      if (Number(sums.REQUESTS) >= TURN_LIMITS[turn.kind].requests) return { ok: false, code: "TURN_LIMIT" };
      const scopes: MoneyScope[] = ["QUESTION", "PERSON_DAY", ...(turn.group_id === null ? [] : ["GROUP_DAY", "GROUP_MONTH"] as const),
        "ALL_DAY", "ALL_MONTH", ...(Number(sums.NEW) === 0 ? [] : ["NEW_ACCOUNTS_DAY"] as const)];
      const passed = firstPassedLimit(Object.fromEntries(scopes.map((s) => [s, BigInt(sums[s])])), scopes, amount);
      if (passed !== null) return { ok: false, code: PASSED[passed] };
      const made = await client.query<{ id: string }>(
        `INSERT INTO ai_calls (turn_id, group_id, asker, role, state, reserved, sent_bytes, created_at)
         VALUES ($1, $2, $3, $4, 'RESERVED', $5, $6, $7::timestamptz) RETURNING id`,
        [turnId, turn.group_id, turn.asker, role, amount.toString(), sentBytes, at]);
      return { ok: true, callId: made.rows[0]!.id };
    }, { lock: "ai-budget", waitMs: 5_000 }),

    /** Books what a request cost. An uncertain one may be corrected when counts arrive; a settled one stays. */
    settle: (callId: string, outcome: Outcome, stopReason: string | null = null): Promise<boolean> =>
      write(db, (client) => settleWith(client, callId, outcome, stopReason), { lock: "ai-budget", waitMs: 5_000 }),

    /** Requests of turns that have ended without settling them: booked as sent, with no counts. */
    endDeadCalls: (): Promise<number> => write(db, async (client) => {
      const { rows } = await client.query<{ id: string; sent_bytes: number }>(
        `SELECT c.id, c.sent_bytes FROM ai_calls c WHERE c.state = 'RESERVED'
            AND NOT EXISTS (SELECT 1 FROM ai_turns t WHERE t.id = c.turn_id AND t.state = 'RUNNING')`);
      for (const call of rows) await settleWith(client, call.id, { kind: "NO_COUNTS", sentBytes: call.sent_bytes }, null);
      return rows.length;
    }, { lock: "ai-budget", waitMs: 5_000 }),
  };
}
export type Budget = ReturnType<typeof createBudget>;
