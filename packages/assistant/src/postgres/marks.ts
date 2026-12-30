/**
 * Marks and "what I understood". Code alone says who said what and which figure: a mark is made only from a member's own
 * message that may be read now and that the strict rules reader understands whole. Words are never copied; every read
 * goes through `ai_readable_messages`, so a yes taken back, an erased message or a member who left takes the quote and
 * the mark away at once. A mark is no vote: nothing about money or rules reads these tables.
 */
import { hear } from "../words/index.ts";
import { cashSaid, statedRules } from "../words/drafting/rules.ts";
import type { Coin } from "../shapes/facts.ts";
import type { WishTopic } from "../shapes/wishes.ts";
import { write, type Database, type Queryable } from "./db.ts";

/** Moves of one person in one group in a minute. */
export const MARK_MOVES_A_MINUTE = 20;

export interface Pointed { readonly messageId: string; readonly start: number; readonly stop: number; readonly topic: WishTopic }
export interface Mark {
  readonly userId: string;
  readonly coin: Coin;
  readonly bps: number;
  readonly revision: number;
  readonly messageId: string;
  /** The whole message as it stands, and when it was written. */
  readonly words: string;
  readonly saidAt: Date;
  readonly movedAt: Date | null;
}
export interface MarkCard { readonly coin: Coin; readonly agreed: boolean; readonly marks: readonly Mark[] }
export interface UnderstoodWish {
  readonly messageId: string;
  readonly author: string;
  readonly at: Date;
  /** Cut by code from the message as it stands. */
  readonly words: string;
  readonly topic: WishTopic;
}
export type MoveResult = "DONE" | "NOT_FOUND" | "CHANGED" | "TOO_FAST";

const COINS_OF: Readonly<Record<string, readonly Coin[]>> = { MIXED: ["USDC", "XLM"], USDC_ONLY: ["USDC"], XLM_ONLY: ["XLM"] };
const calm = (text: string): boolean => !hear(text).distress;

const readable = (alias: string): string =>
  `JOIN ai_readable_messages r ON r.group_id = ${alias}.group_id AND r.id = ${alias}.source_event AND r.author = ${alias}.user_id`;

export function createMarks(db: Database) {
  const coinsOf = async (client: Queryable, groupId: string): Promise<readonly Coin[]> => {
    const { rows } = await client.query<{ mode: string }>("SELECT mode FROM asset_groups WHERE group_id = $1", [groupId]);
    return COINS_OF[rows[0]?.mode ?? ""] ?? [];
  };

  /** Whether Sync may read new words of this group now: everything on, the group let in and switched on. */
  const reads = async (client: Queryable, groupId: string): Promise<boolean> => (await client.query(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM ai_switches WHERE scope = 'ALL' AND is_on)
        AND EXISTS (SELECT 1 FROM ai_allowed_groups WHERE group_id = $1)
        AND EXISTS (SELECT 1 FROM ai_switches WHERE scope = 'GROUP' AND scope_id = $1 AND is_on)`, [groupId])).rowCount === 1;

  /** A mark whose words may no longer be read is taken away for good: older words do not bring it back. */
  const drop = (client: Queryable, groupId: string): Promise<{ rowCount: number | null }> => client.query(
    `UPDATE ai_marks m SET bps = NULL, revision = revision + 1, set_at = statement_timestamp(), moved = false
      WHERE m.group_id = $1 AND m.bps IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM ai_readable_messages r WHERE r.group_id = m.group_id AND r.id = m.source_event AND r.author = m.user_id)`,
    [groupId]);

  /** Reads what has been written into marks. True when a mark changed. */
  async function sync(client: Queryable, groupId: string): Promise<boolean> {
    let changed = ((await drop(client, groupId)).rowCount ?? 0) > 0;
    const coins = await coinsOf(client, groupId);
    if (coins.length === 0 || !await reads(client, groupId)) return changed;
    const { rows } = await client.query<{ id: string; author: string; occurred_at: Date; text: string }>(
      `SELECT id, author, occurred_at, text FROM ai_readable_messages
        WHERE group_id = $1 AND occurred_at > statement_timestamp() - interval '30 days' ORDER BY seq DESC LIMIT 200`, [groupId]);
    const latest = new Map<string, { author: string; coin: Coin; bps: number | null; id: string; at: Date }>();
    for (const m of rows.reverse()) {
      if (!calm(m.text)) continue;
      for (const [coin, bps] of cashSaid(m.text, coins)) latest.set(`${m.author}|${coin}`, { author: m.author, coin, bps, id: m.id, at: m.occurred_at });
    }
    for (const said of latest.values()) {
      // The time is compared in the database, which keeps more of it than this program does.
      const { rowCount } = await client.query(
        `INSERT INTO ai_marks (group_id, user_id, coin, bps, source_event, set_at)
         SELECT $1, $2, $3, $4::int, e.id, e.occurred_at FROM chat_events e WHERE e.id = $5 AND $4::int IS NOT NULL
         ON CONFLICT (group_id, user_id, rule, coin) DO NOTHING`, [groupId, said.author, said.coin, said.bps, said.id]);
      const later = await client.query(
        `UPDATE ai_marks m SET bps = $4::int, source_event = e.id, set_at = e.occurred_at, moved = false, revision = revision + 1
           FROM chat_events e
          WHERE m.group_id = $1 AND m.user_id = $2 AND m.coin = $3 AND e.id = $5 AND m.source_event <> e.id AND e.occurred_at > m.set_at`,
        [groupId, said.author, said.coin, said.bps, said.id]);
      changed ||= (rowCount ?? 0) > 0 || (later.rowCount ?? 0) > 0;
    }
    return changed;
  }

  async function held(client: Queryable, groupId: string): Promise<Mark[]> {
    const { rows } = await client.query<{
      user_id: string; coin: Coin; bps: number; revision: number; source_event: string; text: string; occurred_at: Date; set_at: Date; moved: boolean;
    }>(
      `SELECT m.user_id, m.coin, m.bps, m.revision, m.source_event, r.text, r.occurred_at, m.set_at, m.moved
         FROM ai_marks m ${readable("m")} WHERE m.group_id = $1 AND m.bps IS NOT NULL ORDER BY m.coin, r.occurred_at, m.user_id`, [groupId]);
    return rows.filter((r) => calm(r.text)).map((r) => ({
      userId: r.user_id, coin: r.coin, bps: r.bps, revision: r.revision, messageId: r.source_event, words: r.text,
      saidAt: r.occurred_at, movedAt: r.moved ? r.set_at : null,
    }));
  }

  /** A card for each coin on which two or more marks differ, or are equal after having differed. */
  async function cards(client: Queryable, groupId: string): Promise<MarkCard[]> {
    const all = await held(client, groupId);
    const out: MarkCard[] = [];
    for (const coin of await coinsOf(client, groupId)) {
      const marks = all.filter((m) => m.coin === coin);
      if (marks.length < 2) continue;
      const agreed = new Set(marks.map((m) => m.bps)).size === 1;
      if (!agreed) await client.query("INSERT INTO ai_mark_fields (group_id, coin) VALUES ($1, $2) ON CONFLICT DO NOTHING", [groupId, coin]);
      else if ((await client.query("SELECT 1 FROM ai_mark_fields WHERE group_id = $1 AND coin = $2", [groupId, coin])).rowCount !== 1) continue;
      out.push({ coin, agreed, marks });
    }
    return out;
  }

  /** One writer of a group's marks at a time. */
  const locked = <T>(groupId: string, work: (client: Queryable) => Promise<T>): Promise<T> =>
    write(db, work, { lock: `ai-marks:${groupId}`, waitMs: 4_000 });

  return {
    /** The cards of a group as they are now. `mayRead` false: the server's AI is off, so nothing new is read. */
    view(groupId: string, mayRead: boolean): Promise<{ cards: MarkCard[]; changed: boolean }> {
      return locked(groupId, async (client) => {
        const changed = mayRead ? await sync(client, groupId) : ((await drop(client, groupId)).rowCount ?? 0) > 0;
        return { cards: await cards(client, groupId), changed };
      });
    },

    /** A person's own mark, moved. `revision` is the one they saw: newer words or another tab refuse the move. */
    move(userId: string, groupId: string, coin: Coin, bps: number, revision: number, mayRead: boolean): Promise<MoveResult> {
      return locked(groupId, async (client): Promise<MoveResult> => {
        if (mayRead) await sync(client, groupId);
        const { rows } = await client.query<{ revision: number; fresh: boolean; window_moves: number }>(
          `SELECT m.revision, m.window_start > statement_timestamp() - interval '1 minute' AS fresh, m.window_moves
             FROM ai_marks m ${readable("m")}
             JOIN memberships me ON me.group_id = m.group_id AND me.user_id = m.user_id AND me.status = 'ACTIVE'
            WHERE m.group_id = $1 AND m.user_id = $2 AND m.coin = $3 AND m.bps IS NOT NULL FOR UPDATE OF m`, [groupId, userId, coin]);
        const row = rows[0];
        if (!row) return "NOT_FOUND";
        if (row.revision !== revision) return "CHANGED";
        if (row.fresh && row.window_moves >= MARK_MOVES_A_MINUTE) return "TOO_FAST";
        // Counted over every coin of theirs, so that two fields are not twice the room.
        const { rows: all } = await client.query<{ n: number }>(
          "SELECT coalesce(sum(window_moves), 0)::int AS n FROM ai_marks WHERE group_id = $1 AND user_id = $2 AND window_start > statement_timestamp() - interval '1 minute'",
          [groupId, userId]);
        if (all[0]!.n >= MARK_MOVES_A_MINUTE) return "TOO_FAST";
        await client.query(
          `UPDATE ai_marks SET bps = $4, revision = revision + 1, set_at = statement_timestamp(), moved = true,
                  window_moves = CASE WHEN window_start > statement_timestamp() - interval '1 minute' THEN window_moves + 1 ELSE 1 END,
                  window_start = CASE WHEN window_start > statement_timestamp() - interval '1 minute' THEN window_start ELSE statement_timestamp() END
            WHERE group_id = $1 AND user_id = $2 AND coin = $3`, [groupId, userId, coin, bps]);
        await cards(client, groupId);
        return "DONE";
      });
    },

    /** Always possible for one's own, also with everything off and in any number. */
    withdraw(userId: string, groupId: string, coin: Coin): Promise<boolean> {
      return locked(groupId, async (client) => (await client.query(
        `UPDATE ai_marks SET bps = NULL, revision = revision + 1, set_at = statement_timestamp(), moved = false
          WHERE group_id = $1 AND user_id = $2 AND coin = $3 AND bps IS NOT NULL`, [groupId, userId, coin])).rowCount === 1);
    },

    /** The groups in which this person has a mark, so that the others can be told to read again. */
    async groupsOf(userId: string): Promise<string[]> {
      const { rows } = await db.query<{ group_id: string }>("SELECT DISTINCT group_id FROM ai_marks WHERE user_id = $1", [userId]);
      return rows.map((r) => r.group_id);
    },

    /** The words of messages that may be read now. */
    async texts(groupId: string, ids: readonly string[]): Promise<Map<string, string>> {
      const { rows } = await db.query<{ id: string; text: string }>(
        "SELECT id, text FROM ai_readable_messages WHERE group_id = $1 AND id = ANY($2::uuid[])", [groupId, ids]);
      return new Map(rows.filter((r) => calm(r.text)).map((r) => [r.id, r.text]));
    },

    async note(turnId: string, wishes: readonly Pointed[]): Promise<void> {
      for (const w of wishes) {
        await db.query(
          `INSERT INTO ai_turn_wishes (turn_id, message_id, start, stop, topic)
           SELECT $1, $2, $3, $4, $5 WHERE (SELECT count(*) FROM ai_turn_wishes WHERE turn_id = $1) < 10 ON CONFLICT DO NOTHING`,
          [turnId, w.messageId, w.start, w.stop, w.topic]);
      }
    },

    /** The turn, for whoever may see its answer's sources. */
    async turn(turnId: string): Promise<{ kind: string; groupId: string | null; asker: string } | null> {
      const { rows } = await db.query<{ kind: string; group_id: string | null; asker: string }>(
        "SELECT kind, group_id, asker FROM ai_turns WHERE id = $1 AND state = 'DONE' AND erased_at IS NULL AND answer IS NOT NULL", [turnId]);
      return rows[0] ? { kind: rows[0].kind, groupId: rows[0].group_id, asker: rows[0].asker } : null;
    },

    /**
     * The wishes Sync took from the messages this turn read: what the model pointed at, and every message that states a
     * figure for a rule, which code reads by itself. Only from messages that may still be read.
     */
    async understood(turnId: string, groupId: string): Promise<UnderstoodWish[]> {
      const { rows } = await db.query<{ id: string; author: string; occurred_at: Date; text: string; pointed: { start: number; stop: number; topic: WishTopic }[] | null }>(
        `SELECT r.id, r.author, r.occurred_at, r.text,
                (SELECT json_agg(json_build_object('start', w.start, 'stop', w.stop, 'topic', w.topic) ORDER BY w.start)
                   FROM ai_turn_wishes w WHERE w.turn_id = $1 AND w.message_id = r.id) AS pointed
           FROM ai_readable_messages r
          WHERE r.group_id = $2 AND r.id IN (SELECT ref FROM ai_turn_reads WHERE turn_id = $1 AND kind IN ('QUESTION', 'MESSAGE'))
          ORDER BY r.seq`, [turnId, groupId]);
      return rows.filter((r) => calm(r.text)).flatMap((r) => {
        const base = { messageId: r.id, author: r.author, at: r.occurred_at };
        if (r.pointed) return r.pointed.map((p) => ({ ...base, words: r.text.slice(p.start, p.stop), topic: p.topic }));
        return statedRules(r.text)?.length ? [{ ...base, words: r.text, topic: "GOAL" as const }] : [];
      }).filter((w) => w.words.trim() !== "").slice(-20);
    },
  };
}
export type Marks = ReturnType<typeof createMarks>;
