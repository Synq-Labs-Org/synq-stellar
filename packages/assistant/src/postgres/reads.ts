/**
 * What may be read for one turn, over the `sync_ai` login. Every call takes only the turn's id: the database looks up
 * who asked and where, tests consent, membership and the switches, and notes every id it hands out. A turn that may not
 * read gives nothing, the same as a turn with nothing to read.
 *
 * Words of somebody in distress stay where they were written: nothing that hands out words gives them, whoever asks.
 */
import type { CATCH_UP_WINDOWS, TurnKind } from "../shapes/index.ts";
import { hear } from "../words/index.ts";
import { boundTo, type Queryable, type TextCipher } from "./db.ts";

export interface OpenTurn { readonly kind: TurnKind; readonly groupId: string | null; readonly asker: string }
export interface Said { readonly id: string; readonly author: string; readonly at: Date; readonly text: string }
export interface Found extends Said { readonly wordsFound: number }
export interface CaughtUp {
  readonly messages: readonly (Said & { readonly cut: boolean })[];
  readonly from: string;
  readonly to: string;
  readonly read: number;
  readonly mayNotRead: number;
  readonly mostUnread: boolean;
}
export interface Wish {
  readonly source: "WISH" | "PREFERENCE";
  readonly id: string;
  readonly revision: number;
  readonly owner: string;
  readonly audience: "GROUP" | "PERSON";
  /** Null for a wish with a figure, whose `text` is the stored record as JSON. */
  readonly topic: string | null;
  readonly text: string;
  readonly confirmedAt: Date;
}
export interface EarlierTurn { readonly id: string; readonly asker: string; readonly askedAt: Date; readonly question: string; readonly answer: string }
/** `readSince` is null for a member whose words are not read. */
export interface TurnMember { readonly userId: string; readonly username: string | null; readonly readSince: Date | null }
export interface Search {
  readonly words?: readonly string[];
  readonly from?: Date;
  readonly to?: Date;
  /** Only messages before this one. */
  readonly before?: string;
  readonly limit?: number;
}
export type CatchUpWindow = (typeof CATCH_UP_WINDOWS)[number];

interface SaidRow { id: string; author: string; said_at: Date; text: string }
const calm = (words: string): boolean => !hear(words).distress;
const said = (row: SaidRow): Said => ({ id: row.id, author: row.author, at: row.said_at, text: row.text });

export function createReads(db: Queryable, cipher: TextCipher) {
  const open = async (turnId: string): Promise<OpenTurn | null> => {
    const { rows } = await db.query<{ kind: TurnKind; group_id: string | null; asker: string }>("SELECT * FROM ai_open_turn($1)", [turnId]);
    const row = rows[0];
    return row ? { kind: row.kind, groupId: row.group_id, asker: row.asker } : null;
  };

  return {
    /** Also the gate for live reads of money and rules: their ids of person and group come from here alone. */
    openTurn: open,

    async question(turnId: string): Promise<{ messageId: string | null; text: string } | null> {
      const turn = await open(turnId);
      if (!turn) return null;
      const { rows } = await db.query<{ message_id: string | null; text: string | null; sealed: string | null }>("SELECT * FROM ai_question($1)", [turnId]);
      const row = rows[0];
      if (!row) return null;
      const text = row.sealed === null ? row.text! : cipher.open(row.sealed, turnId, boundTo("ai_turns", turn.asker, turn.groupId));
      return calm(text) ? { messageId: row.message_id, text } : null;
    },

    async recentChat(turnId: string): Promise<Said[]> {
      return (await db.query<SaidRow>("SELECT * FROM ai_recent_chat($1)", [turnId])).rows.filter((row) => calm(row.text)).map(said);
    },

    async searchChat(turnId: string, search: Search): Promise<{ messages: Found[]; leftOut: number }> {
      const { rows } = await db.query<SaidRow & { words_found: number; matches: string }>(
        "SELECT * FROM ai_search_chat($1, $2, $3, $4, $5, $6)",
        [turnId, search.words ?? [], search.from ?? null, search.to ?? null, search.before ?? null, search.limit ?? null]);
      return {
        messages: rows.filter((row) => calm(row.text)).map((row) => ({ ...said(row), wordsFound: row.words_found })),
        leftOut: rows.length === 0 ? 0 : Number(rows[0]!.matches) - rows.length,
      };
    },

    /** For filling the rules form: what may be read of the last thirty days, oldest first. */
    async draftChat(turnId: string): Promise<Said[]> {
      return (await db.query<SaidRow>("SELECT * FROM ai_draft_chat($1)", [turnId])).rows.filter((row) => calm(row.text)).map(said);
    },

    async catchUp(turnId: string): Promise<CaughtUp | null> {
      const { rows } = await db.query<{ read: (Omit<CaughtUp, "messages"> & { messages: { id: string; author: string; at: string; text: string; cut: boolean; whole: string }[] }) | null }>(
        "SELECT ai_catch_up($1) AS read", [turnId]);
      const found = rows[0]?.read;
      if (!found) return null;
      const messages = found.messages.filter((m) => calm(m.whole));
      return {
        ...found, from: new Date(found.from).toISOString(), to: new Date(found.to).toISOString(),
        read: found.read - (found.messages.length - messages.length),
        messages: messages.map((m) => ({ id: m.id, author: m.author, at: new Date(m.at), text: m.text, cut: m.cut })),
      };
    },

    async wishes(turnId: string): Promise<Wish[]> {
      const turn = await open(turnId);
      if (!turn) return [];
      const { rows } = await db.query<{
        source: Wish["source"]; ref: string; revision: number; owner: string; audience: Wish["audience"]; topic: string | null; body: string; confirmed_at: Date;
      }>("SELECT * FROM ai_wishes($1)", [turnId]);
      return rows.map((r): Wish => ({
        source: r.source, id: r.ref, revision: r.revision, owner: r.owner, audience: r.audience, topic: r.topic, confirmedAt: r.confirmed_at,
        text: r.audience === "PERSON" ? cipher.open(r.body, r.ref, boundTo("ai_wishes", r.owner, null)) : r.body,
      })).filter((wish) => calm(wish.text));
    },

    /** Newest first. */
    async talk(turnId: string): Promise<EarlierTurn[]> {
      const { rows } = await db.query<{
        id: string; asker: string; asked_at: Date; question: string | null; sealed_question: string | null; answer: string; group_id: string | null;
      }>("SELECT * FROM ai_talk($1)", [turnId]);
      return rows.map((r) => {
        // A sealed question marks a turn only its asker sees; its answer is sealed the same way.
        const openSealed = (value: string) => cipher.open(value, r.id, boundTo("ai_turns", r.asker, r.group_id));
        return {
          id: r.id, asker: r.asker, askedAt: r.asked_at,
          question: r.sealed_question === null ? r.question! : openSealed(r.sealed_question),
          answer: r.sealed_question === null ? r.answer : openSealed(r.answer),
        };
      }).filter((turn) => calm(turn.question));
    },

    async members(turnId: string): Promise<TurnMember[]> {
      const { rows } = await db.query<{ user_id: string; username: string | null; read_since: Date | null }>("SELECT * FROM ai_members($1)", [turnId]);
      return rows.map((r) => ({ userId: r.user_id, username: r.username, readSince: r.read_since }));
    },

    async ownMessages(turnId: string): Promise<{ id: string; at: Date; text: string }[]> {
      const { rows } = await db.query<{ id: string; said_at: Date; text: string }>("SELECT * FROM ai_own_messages($1)", [turnId]);
      return rows.filter((r) => calm(r.text)).map((r) => ({ id: r.id, at: r.said_at, text: r.text }));
    },
  };
}
export type Reads = ReturnType<typeof createReads>;
