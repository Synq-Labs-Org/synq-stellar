/**
 * Wishes in a person's own words. The model may only point at words of the asker's own message, as a suggestion that
 * person confirms; it is never read back before that. Wishes with a figure stay in the app's typed preferences.
 */
import { randomUUID } from "node:crypto";
import { wishWords, type WishPointer, type WishTopic } from "../shapes/index.ts";
import { hear } from "../words/index.ts";
import { boundTo, write, type Database, type Queryable, type TextCipher } from "./db.ts";
import { eraseWishes, eraseTurns, readMessage } from "./erase.ts";

const KEPT_DAYS = 180;
const SUGGESTED_DAYS = 7;

/** No figure, amount, address, link or anything shaped like a secret: those are not wishes. */
export const mayBeKept = (words: string): boolean =>
  words.trim() !== "" && words.length <= 280 && !/[\p{N}\p{Sc}%@]|:\/\/|www\.|\p{L}\.\p{L}{2}|\S{32}/u.test(words);

export const WISH_UNREAD_REASONS = [
  "NOT_CONFIRMED", "EXPIRED", "NO_CONSENT", "BEFORE_CONSENT", "OWN_SWITCH_OFF", "SOURCE_GONE", "HELD_BACK",
] as const;
export type WishUnreadReason = (typeof WISH_UNREAD_REASONS)[number];

export interface StoredWish {
  readonly id: string;
  readonly owner: string;
  readonly groupId: string | null;
  readonly groupName: string | null;
  readonly audience: "GROUP" | "PERSON";
  readonly topic: WishTopic;
  readonly state: "SUGGESTED" | "CONFIRMED";
  /** Null when private words cannot be opened here. */
  readonly text: string | null;
  readonly revision: number;
  /** When it was last said to be true, or else written. */
  readonly saidAt: Date;
  readonly expiresAt: Date;
  /** Whether it is given to the AI: the owner's yes and own switch, and what the words are. */
  readonly readable: boolean;
  /** Why it is not given to the AI, or null when it is. Neutral when held back for safety. */
  readonly unreadableReason: WishUnreadReason | null;
}

/** Where a wish of one's own is. */
export interface OwnWish { readonly groupId: string | null; readonly state: StoredWish["state"] }

/** A member now who has been one since the wish was written, or a wish of no group. */
const stillIn = `(w.group_id IS NULL OR EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = w.group_id AND m.user_id = w.owner_user_id
  AND m.status = 'ACTIVE' AND w.created_at >= m.joined_at))`;
/** A wish asked to be forgotten ends at the epoch: unread at once, and erased by the daily job if nothing else does. */
const kept = "w.expires_at > 'epoch'";

/** The table's own limit, for a wish that comes back into use without changing state. Under the table's lock. */
async function room(client: Queryable, userId: string, wishId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('ai-wish:' || $1, 0))", [userId]);
  const { rows } = await client.query<{ full: boolean }>(
    `SELECT count(o.id) >= CASE w.state WHEN 'CONFIRMED' THEN 20 ELSE 5 END AS full FROM ai_wishes w
       LEFT JOIN ai_wishes o ON o.owner_user_id = w.owner_user_id AND o.state = w.state AND o.id <> w.id AND o.audience = w.audience
         AND o.group_id IS NOT DISTINCT FROM w.group_id AND o.expires_at > statement_timestamp()
      WHERE w.id = $1 AND w.owner_user_id = $2 AND w.expires_at <= statement_timestamp() GROUP BY w.state`, [wishId, userId]);
  if (rows[0]?.full) throw new Error("too many wishes");
}

export function createWishes(db: Database, cipher: TextCipher) {
  const open = (body: string, wishId: string, owner: string): string | null => {
    try {
      return cipher.open(body, wishId, boundTo("ai_wishes", owner, null));
    } catch {
      return null;
    }
  };
  const read = async (where: string, values: unknown[]): Promise<StoredWish[]> => {
    const { rows } = await db.query<{
      id: string; owner_user_id: string; group_id: string | null; group_name: string | null; audience: StoredWish["audience"]; topic: WishTopic;
      state: StoredWish["state"]; body: string; revision: number; said_at: Date; expires_at: Date; readable: boolean;
      unreadable_reason: Exclude<WishUnreadReason, "HELD_BACK"> | null;
    }>(
      `SELECT w.id, w.owner_user_id, w.group_id, g.name AS group_name, w.audience, w.topic, w.state, w.body, w.revision,
              coalesce(w.confirmed_at, w.created_at) AS said_at, w.expires_at,
              EXISTS (SELECT 1 FROM ai_usable_wishes u WHERE u.id = w.id) AS readable,
              CASE
                WHEN EXISTS (SELECT 1 FROM ai_usable_wishes u WHERE u.id = w.id) THEN NULL
                WHEN w.state <> 'CONFIRMED' THEN 'NOT_CONFIRMED'
                WHEN w.expires_at <= statement_timestamp() THEN 'EXPIRED'
                WHEN EXISTS (SELECT 1 FROM ai_blocked_sources b WHERE b.event_id = w.source_event)
                  OR EXISTS (SELECT 1 FROM chat_events e WHERE e.id = w.source_event AND e.payload ? 'erased') THEN 'SOURCE_GONE'
                WHEN w.audience = 'PERSON' THEN 'OWN_SWITCH_OFF'
                WHEN EXISTS (SELECT 1 FROM ai_switches s WHERE s.scope = 'PERSON' AND s.scope_id = w.owner_user_id AND NOT s.is_on) THEN 'OWN_SWITCH_OFF'
                WHEN NOT EXISTS (SELECT 1 FROM ai_speakers p WHERE p.group_id = w.group_id AND p.user_id = w.owner_user_id) THEN 'NO_CONSENT'
                ELSE 'BEFORE_CONSENT'
              END AS unreadable_reason
         FROM ai_wishes w LEFT JOIN groups g ON g.id = w.group_id
        WHERE ${kept} AND ${stillIn} AND ${where} ORDER BY w.created_at, w.id`, values);
    return rows.map((r) => {
      const text = r.audience === "PERSON" ? open(r.body, r.id, r.owner_user_id) : r.body;
      const heldBack = r.readable && text !== null && hear(text).distress;
      return {
        id: r.id, owner: r.owner_user_id, groupId: r.group_id, groupName: r.group_name, audience: r.audience, topic: r.topic, state: r.state,
        revision: r.revision, saidAt: r.said_at, expiresAt: r.expires_at, text,
        readable: r.readable && !heldBack,
        unreadableReason: heldBack ? "HELD_BACK" : r.unreadable_reason,
      };
    });
  };

  return {
    /**
     * From a turn that reads wishes: the words are cut by code from a message that turn read and the asker wrote. Null
     * when the turn is closed, the message is not one of those, or the words may not be kept.
     */
    async suggest(turnId: string, pointer: { readonly messageId: string; readonly topic: WishTopic; readonly part: WishPointer["part"] }): Promise<string | null> {
      return write(db, async (client) => {
        const { rows } = await client.query<{ group_id: string; asker: string; text: string }>(
          `SELECT t.group_id, t.asker, e.payload->>'text' AS text FROM ai_open_turn($1) t
             JOIN ai_turn_reads r ON r.turn_id = $1 AND r.kind = 'MESSAGE' AND r.ref = $2
             JOIN chat_events e ON e.id = r.ref AND e.actor = t.asker::text WHERE t.kind = 'UNDERSTAND'`,
          [turnId, pointer.messageId]);
        const found = rows[0];
        const words = found && wishWords(found.text, pointer.part)?.words;
        if (!found || !words || !mayBeKept(words)) return null;
        const made = await client.query<{ id: string }>(
          `INSERT INTO ai_wishes (audience, group_id, owner_user_id, topic, state, written_by, body, source_event, expires_at)
           SELECT 'GROUP', $1, $2, $3, 'SUGGESTED', 'MODEL', $4, $5, statement_timestamp() + make_interval(days => $6)
            WHERE NOT EXISTS (SELECT 1 FROM ai_wishes WHERE source_event = $5 AND body = $4) RETURNING id`,
          [found.group_id, found.asker, pointer.topic, words, pointer.messageId, SUGGESTED_DAYS]);
        return made.rows[0]?.id ?? null;
      });
    },

    /** Typed by the person, so it is confirmed at once. No group: seen by them alone. */
    async add(userId: string, input: {
      readonly groupId: string | null; readonly topic: WishTopic; readonly words: string;
      /** The person's own message the words were taken from: the wish is erased with it. */
      readonly sourceMessageId?: string | undefined;
    }): Promise<string | null> {
      if (!mayBeKept(input.words)) return null;
      const id = randomUUID();
      const body = input.groupId === null ? cipher.seal(input.words, id, boundTo("ai_wishes", userId, null)) : input.words;
      const source = input.sourceMessageId ?? null;
      return write(db, async (client) => {
        if (source !== null) {
          // Their own words, literally there, in a group they are in; a group wish only from that group's chat.
          const own = await client.query(
            `SELECT 1 FROM chat_events e JOIN memberships m ON m.group_id = e.group_id AND m.user_id = $2::uuid AND m.status = 'ACTIVE'
              WHERE e.id = $1 AND e.actor = $2::uuid::text AND e.kind = 'MESSAGE' AND NOT (e.payload ? 'erased')
                AND strpos(e.payload->>'text', $3) > 0 AND ($4::uuid IS NULL OR e.group_id = $4) FOR SHARE OF e`,
            [source, userId, input.words, input.groupId]);
          if (!own.rowCount) return null;
          // Asked twice, it is kept once. Private words are sealed, so those are told apart by their message and topic.
          const had = await client.query<{ id: string }>(
            `SELECT id FROM ai_wishes WHERE owner_user_id = $1 AND source_event = $2 AND group_id IS NOT DISTINCT FROM $3::uuid AND expires_at > statement_timestamp()
                AND ($3::uuid IS NULL AND topic = $4 OR body = $5)`, [userId, source, input.groupId, input.topic, input.words]);
          if (had.rows[0]) return had.rows[0].id;
        }
        const made = await client.query(
          `INSERT INTO ai_wishes (id, audience, group_id, owner_user_id, topic, state, written_by, body, confirmed_at, confirmed_by, expires_at, source_event)
           SELECT $1, $2, $3::uuid, $4::uuid, $5, 'CONFIRMED', 'PERSON', $6, statement_timestamp(), $4::uuid, statement_timestamp() + make_interval(days => $7), $8::uuid
            WHERE $3::uuid IS NULL OR EXISTS (SELECT 1 FROM memberships WHERE group_id = $3 AND user_id = $4 AND status = 'ACTIVE')`,
          [id, input.groupId === null ? "PERSON" : "GROUP", input.groupId, userId, input.topic, body, KEPT_DAYS, source]);
        return made.rowCount === 1 ? id : null;
      });
    },

    /** The owner's yes to a suggestion, or "still true" to a wish of theirs. */
    async confirm(userId: string, wishId: string): Promise<boolean> {
      return write(db, async (client) => {
        await room(client, userId, wishId);
        return (await client.query(
          `UPDATE ai_wishes w SET state = 'CONFIRMED', confirmed_at = statement_timestamp(), confirmed_by = w.owner_user_id,
                  expires_at = statement_timestamp() + make_interval(days => $3)
            WHERE w.id = $1 AND w.owner_user_id = $2 AND (w.state = 'CONFIRMED' OR w.expires_at > statement_timestamp()) AND ${kept} AND ${stillIn}`,
          [wishId, userId, KEPT_DAYS])).rowCount === 1;
      });
    },

    /** The owner's new words. `revision` is the one they saw, so that an old tab changes nothing. */
    async change(userId: string, wishId: string, revision: number, words: string): Promise<boolean> {
      if (!mayBeKept(words)) return false;
      return write(db, async (client) => {
        const { rows } = await client.query<{ audience: string }>(
          `SELECT w.audience FROM ai_wishes w WHERE w.id = $1 AND w.owner_user_id = $2 AND w.revision = $3 AND ${kept} AND ${stillIn} FOR UPDATE`,
          [wishId, userId, revision]);
        if (!rows[0]) return false;
        const body = rows[0].audience === "PERSON" ? cipher.seal(words, wishId, boundTo("ai_wishes", userId, null)) : words;
        await client.query("UPDATE ai_wishes SET body = $2, revision = revision + 1 WHERE id = $1", [wishId, body]);
        return true;
      });
    },

    /** Only the owner. "No" to a suggestion is this too. */
    async forget(userId: string, wishId: string): Promise<boolean> {
      return write(db, async (client) => (await eraseWishes(client, "PERSON", "w.id = $1 AND w.owner_user_id = $2", [wishId, userId])) === 1);
    },

    /** The owner's own wish, if it is still theirs to see. */
    async own(userId: string, wishId: string): Promise<OwnWish | null> {
      const { rows } = await db.query<{ group_id: string | null; state: StoredWish["state"] }>(
        `SELECT w.group_id, w.state FROM ai_wishes w WHERE w.id = $1 AND w.owner_user_id = $2 AND ${kept} AND ${stillIn}`, [wishId, userId]);
      return rows[0] ? { groupId: rows[0].group_id, state: rows[0].state } : null;
    },

    /** Forgotten, with a way back until it is erased. Also for somebody who has left: forgetting is never refused. */
    async setAside(userId: string, wishId: string): Promise<OwnWish | null> {
      return write(db, async (client) => {
        const { rows } = await client.query<{ group_id: string | null; state: StoredWish["state"] }>(
          `UPDATE ai_wishes w SET expires_at = 'epoch' WHERE w.id = $1 AND w.owner_user_id = $2 AND ${kept} RETURNING w.group_id, w.state`,
          [wishId, userId]);
        return rows[0] ? { groupId: rows[0].group_id, state: rows[0].state } : null;
      });
    },

    /** "Undo". The end it had follows from when it was said, so nothing about it had to be remembered. */
    async restore(userId: string, wishId: string): Promise<OwnWish | null> {
      return write(db, async (client) => {
        await room(client, userId, wishId);
        const { rows } = await client.query<{ group_id: string | null; state: StoredWish["state"] }>(
          `UPDATE ai_wishes w SET expires_at = CASE w.state WHEN 'CONFIRMED' THEN w.confirmed_at + make_interval(days => $3)
                                                           ELSE w.created_at + make_interval(days => $4) END
            WHERE w.id = $1 AND w.owner_user_id = $2 AND w.expires_at = 'epoch' AND ${stillIn} RETURNING w.group_id, w.state`,
          [wishId, userId, KEPT_DAYS, SUGGESTED_DAYS]);
        return rows[0] ? { groupId: rows[0].group_id, state: rows[0].state } : null;
      });
    },

    /** Erases one that was set aside and not taken back. */
    async erase(userId: string, wishId: string): Promise<void> {
      await write(db, async (client) => {
        await eraseWishes(client, "PERSON", "w.id = $1 AND w.owner_user_id = $2 AND w.expires_at = 'epoch'", [wishId, userId]);
      });
    },

    /** Which of these messages a wish of this person was kept from. */
    async keptFrom(userId: string, messageIds: readonly string[]): Promise<Set<string>> {
      const { rows } = await db.query<{ source_event: string }>(
        `SELECT w.source_event FROM ai_wishes w WHERE w.owner_user_id = $1 AND w.source_event = ANY($2::uuid[]) AND w.state = 'CONFIRMED'
            AND w.expires_at > statement_timestamp() AND ${stillIn}`, [userId, messageIds]);
      return new Set(rows.map((r) => r.source_event));
    },

    /** The groups in which this person has wishes. */
    async groupsOf(userId: string): Promise<string[]> {
      const { rows } = await db.query<{ group_id: string }>(
        "SELECT DISTINCT group_id FROM ai_wishes WHERE owner_user_id = $1 AND group_id IS NOT NULL", [userId]);
      return rows.map((r) => r.group_id);
    },

    /**
     * For the page. A group's: every member's confirmed wishes and the reader's own suggestions, to a member only.
     * Without a group: the reader's private ones.
     */
    list(userId: string, groupId: string | null): Promise<StoredWish[]> {
      return read(
        `w.group_id IS NOT DISTINCT FROM $2::uuid
          AND CASE WHEN $2::uuid IS NULL THEN w.owner_user_id = $1
                   ELSE EXISTS (SELECT 1 FROM memberships me WHERE me.group_id = $2 AND me.user_id = $1 AND me.status = 'ACTIVE')
                        AND (w.state = 'CONFIRMED' OR (w.owner_user_id = $1 AND w.expires_at > statement_timestamp())) END`,
        [userId, groupId]);
    },

    /** Everything of one's own, private and in every group, without suggestions that have ended. */
    mine(userId: string): Promise<StoredWish[]> {
      return read("w.owner_user_id = $1 AND (w.state = 'CONFIRMED' OR w.expires_at > statement_timestamp())", [userId]);
    },

    /** Operator or a member's report: Sync reads this message no more, and suggestions made from it go. */
    async block(messageId: string, cause: "INCIDENT" | "PERSON"): Promise<void> {
      await write(db, async (client) => {
        await client.query("INSERT INTO ai_blocked_sources (event_id, cause) VALUES ($1, $2) ON CONFLICT DO NOTHING", [messageId, cause]);
        await eraseTurns(client, cause, readMessage("r.ref = $1", "t.question_event = $1"), [messageId]);
        await eraseWishes(client, "INCIDENT", "w.source_event = $1 AND w.state = 'SUGGESTED'", [messageId]);
      });
    },
  };
}
export type Wishes = ReturnType<typeof createWishes>;
