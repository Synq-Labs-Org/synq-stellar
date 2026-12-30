/**
 * What is kept of a draft: who, where, which kind and which messages. Never a word or a value. Every read for opening
 * one goes through `ai_readable_messages`, the same list the turn's own reads come from, so that a message that may no
 * longer be read is not read here either.
 */
import { write, type Database } from "@sync-stellar/assistant/postgres";
import { LIMITS } from "@sync-stellar/assistant/shapes";
import type { DraftRule, FormDraftKind, GroupAsset } from "@sync-stellar/schemas";

/** `rule` and `coin` empty: the question of an action. */
export interface DraftSource { readonly messageId: string; readonly rule: DraftRule | ""; readonly coin: GroupAsset | "" }
export interface NewDraft {
  /** Null for a form filled from equal marks, which names their coin instead. */
  readonly turnId: string | null;
  readonly marksCoin?: GroupAsset | undefined;
  readonly owner: string;
  readonly groupId: string | null;
  readonly kind: FormDraftKind;
  readonly rulesHash: string | null;
  readonly person: string | null;
  readonly sources: readonly DraftSource[];
}
export interface DraftRow {
  readonly id: string;
  readonly turnId: string | null;
  readonly marksCoin: GroupAsset | null;
  readonly groupId: string | null;
  readonly kind: FormDraftKind;
  readonly rulesHash: string | null;
  readonly person: string | null;
  readonly expiresAt: Date;
  readonly ended: boolean;
  readonly usedAt: Date | null;
  readonly replaced: boolean;
}
export interface ReadMessage { readonly messageId: string; readonly author: string; readonly at: string; readonly text: string }
export interface AskedTurn { readonly questionEvent: string | null; readonly sealed: string | null; readonly askedAt: Date }

interface MessageRow { id: string; author: string; occurred_at: Date; text: string }
const message = (r: MessageRow): ReadMessage => ({ messageId: r.id, author: r.author, at: r.occurred_at.toISOString(), text: r.text });

export function createDraftStore(db: Database) {
  return {
    /** A new draft ends the older one of the same person. */
    make(draft: NewDraft): Promise<{ id: string; expiresAt: Date }> {
      return write(db, async (client) => {
        await client.query("UPDATE ai_drafts SET replaced_at = statement_timestamp() WHERE owner = $1 AND replaced_at IS NULL", [draft.owner]);
        await client.query("DELETE FROM ai_drafts WHERE expires_at < statement_timestamp() - interval '1 day'");
        const { rows } = await client.query<{ id: string; expires_at: Date }>(
          `INSERT INTO ai_drafts (turn_id, owner, group_id, kind, rules_hash, person, expires_at, marks_coin)
           VALUES ($1, $2, $3, $4, $5, $6, statement_timestamp() + make_interval(mins => $7), $8) RETURNING id, expires_at`,
          [draft.turnId, draft.owner, draft.groupId, draft.kind, draft.rulesHash, draft.person, LIMITS.draftMinutes, draft.marksCoin ?? null]);
        const id = rows[0]!.id;
        await client.query(
          `INSERT INTO ai_draft_sources (draft_id, message_id, rule, coin)
           SELECT $1, * FROM unnest($2::uuid[], $3::text[], $4::text[]) ON CONFLICT DO NOTHING`,
          [id, draft.sources.map((s) => s.messageId), draft.sources.map((s) => s.rule), draft.sources.map((s) => s.coin)]);
        return { id, expiresAt: rows[0]!.expires_at };
      }, { lock: `ai-draft:${draft.owner}` });
    },

    /** Only for the person who asked: anybody else finds nothing. */
    async find(ref: string, userId: string): Promise<DraftRow | null> {
      const { rows } = await db.query<{
        id: string; turn_id: string | null; marks_coin: GroupAsset | null; group_id: string | null; kind: FormDraftKind; rules_hash: string | null; person: string | null;
        expires_at: Date; ended: boolean; used_at: Date | null; replaced: boolean;
      }>(
        `SELECT id, turn_id, marks_coin, group_id, kind, rules_hash, person, expires_at, expires_at <= statement_timestamp() AS ended,
                used_at, replaced_at IS NOT NULL AS replaced FROM ai_drafts WHERE id = $1 AND owner = $2`, [ref, userId]);
      const r = rows[0];
      return r ? {
        id: r.id, turnId: r.turn_id, marksCoin: r.marks_coin, groupId: r.group_id, kind: r.kind, rulesHash: r.rules_hash, person: r.person,
        expiresAt: r.expires_at, ended: r.ended, usedAt: r.used_at, replaced: r.replaced,
      } : null;
    },

    async sources(draftId: string): Promise<DraftSource[]> {
      const { rows } = await db.query<{ message_id: string; rule: DraftSource["rule"]; coin: DraftSource["coin"] }>(
        "SELECT message_id, rule, coin FROM ai_draft_sources WHERE draft_id = $1", [draftId]);
      return rows.map((r) => ({ messageId: r.message_id, rule: r.rule, coin: r.coin }));
    },

    /** True for the first opening alone, also when two arrive at once. */
    async use(draftId: string): Promise<boolean> {
      const { rowCount } = await db.query(
        "UPDATE ai_drafts SET used_at = statement_timestamp() WHERE id = $1 AND used_at IS NULL AND replaced_at IS NULL AND expires_at > statement_timestamp()",
        [draftId]);
      return rowCount === 1;
    },

    /**
     * Why this person may not have a form filled here now, or null. As for a turn: everything on, the group on, their
     * yes standing, and for what only they saw, their own switch on.
     */
    async standing(userId: string, groupId: string | null, groupSees: boolean): Promise<"AI_OFF" | "GROUP_OFF" | "WITHDRAWN" | null> {
      const { rows } = await db.query<{ may: boolean; on_all: boolean; on_group: boolean; on_own: boolean }>(
        `SELECT ai_may_ask($1, $2) AND ($3 OR EXISTS (SELECT 1 FROM ai_person_on p WHERE p.user_id = $1)) AS may,
                EXISTS (SELECT 1 FROM ai_switches WHERE scope = 'ALL' AND is_on) AS on_all,
                $2::uuid IS NULL OR EXISTS (SELECT 1 FROM ai_switches WHERE scope = 'GROUP' AND scope_id = $2 AND is_on) AS on_group,
                NOT EXISTS (SELECT 1 FROM ai_switches WHERE scope = 'PERSON' AND scope_id = $1 AND NOT is_on) AS on_own`,
        [userId, groupId, groupSees]);
      const r = rows[0]!;
      if (r.may) return null;
      return !r.on_all || !r.on_own ? "AI_OFF" : !r.on_group ? "GROUP_OFF" : "WITHDRAWN";
    },

    /** Null once the turn is emptied. */
    async turn(turnId: string): Promise<AskedTurn | null> {
      const { rows } = await db.query<{ question_event: string | null; question: string | null; created_at: Date }>(
        "SELECT question_event, question, created_at FROM ai_turns WHERE id = $1 AND erased_at IS NULL", [turnId]);
      const r = rows[0];
      return r ? { questionEvent: r.question_event, sealed: r.question, askedAt: r.created_at } : null;
    },

    /** What `ai_draft_chat` gives a running turn, as it is now. */
    async chat(groupId: string): Promise<ReadMessage[]> {
      const { rows } = await db.query<MessageRow>(
        `SELECT id, author, occurred_at, text FROM ai_readable_messages
          WHERE group_id = $1 AND occurred_at > statement_timestamp() - interval '30 days' ORDER BY seq DESC LIMIT 200`, [groupId]);
      return rows.map(message).reverse();
    },

    async readable(groupId: string, ids: readonly string[]): Promise<ReadMessage[]> {
      const { rows } = await db.query<MessageRow>(
        "SELECT id, author, occurred_at, text FROM ai_readable_messages WHERE group_id = $1 AND id = ANY($2::uuid[])", [groupId, ids]);
      return rows.map(message);
    },

    /** Those of `others` this person blocked, or who blocked them. */
    async blocked(userId: string, others: readonly string[]): Promise<Set<string>> {
      const { rows } = await db.query<{ other: string }>(
        `SELECT blocked AS other FROM blocks WHERE blocker = $1 AND blocked = ANY($2::uuid[])
         UNION SELECT blocker FROM blocks WHERE blocked = $1 AND blocker = ANY($2::uuid[])`, [userId, others]);
      return new Set(rows.map((r) => r.other));
    },

    async userByName(username: string): Promise<{ id: string; name: string; photo: number | null } | null> {
      const { rows } = await db.query<{ id: string; display_name: string; photo: number | null }>(
        `SELECT u.id, u.display_name, CASE WHEN EXISTS (SELECT 1 FROM user_photos p WHERE p.user_id = u.id) THEN u.photo_version END AS photo
           FROM users u WHERE u.username = $1`, [username]);
      return rows[0] ? { id: rows[0].id, name: rows[0].display_name, photo: rows[0].photo } : null;
    },

    /** The last confirmed money of this person's that reached the other through the app. */
    async lastPaid(userId: string, personId: string): Promise<Date | null> {
      const { rows } = await db.query<{ at: Date | null }>(
        `SELECT greatest(
           (SELECT max(confirmed_at) FROM transfer_receipts WHERE payer = $1 AND recipient = $2),
           (SELECT max(coalesce(landed_at, created_at)) FROM wallet_sends WHERE user_id = $1 AND person_id = $2 AND state = 'CONFIRMED')) AS at`, [userId, personId]);
      return rows[0]?.at ?? null;
    },
  };
}
export type DraftStore = ReturnType<typeof createDraftStore>;
