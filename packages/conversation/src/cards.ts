/**
 * Cards in a direct chat: an ordered list beside the messages. A card only points at a record (a request, a receipt, a
 * failed intent); what it shows is read from that record by whoever owns it. Nothing a person types can make one.
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { requireUser } from "./db.ts";
import { parseCursor } from "./events.ts";
import { pageLimit } from "./member-events.ts";
import { notFound, pairOf, requireId } from "./people.ts";

export interface CardInput {
  readonly kind: "REQUEST" | "PAYMENT" | "PAYMENT_FAILED";
  readonly requestId?: string | null;
  readonly receiptId?: string | null;
  readonly intentId?: string | null;
  /** When set, the only one of the two who is shown it. */
  readonly onlyUser?: string | null;
  /** One card per thing that happened, however often it is reported. */
  readonly dedupe: string;
}
export interface DirectCard {
  readonly id: string; readonly chatId: string; readonly seq: string;
  /** The card comes after the message with this number and before the next one. */
  readonly afterSeq: string;
  readonly kind: CardInput["kind"]; readonly requestId: string | null; readonly receiptId: string | null; readonly intentId: string | null;
  readonly createdAt: string;
}

/**
 * Adds a card to the chat of two people, inside the caller's transaction, which must hold their pair's lock: that is what
 * keeps cards in order with each other and with messages. Does nothing when they have no chat or the card is there.
 */
export async function appendCard(client: PoolClient, x: string, y: string, card: CardInput): Promise<boolean> {
  const done = await client.query(
    `INSERT INTO direct_cards (chat_id, seq, id, after_seq, kind, only_user, request_id, receipt_id, intent_id, dedupe)
     SELECT d.id, coalesce((SELECT max(seq) FROM direct_cards c WHERE c.chat_id = d.id), 0) + 1, $3, d.next_seq - 1, $4, $5, $6, $7, $8, $9
       FROM direct_chats d WHERE d.a = $1 AND d.b = $2
     ON CONFLICT (dedupe) DO NOTHING`,
    [...pairOf(x, y), randomUUID(), card.kind, card.onlyUser ?? null, card.requestId ?? null, card.receiptId ?? null, card.intentId ?? null, card.dedupe]);
  return Boolean(done.rowCount);
}

/** The caller's own chat only; what was there stays readable after a removal or a block. */
export async function readCards(pool: Pool, userId: string, chatId: string, options: { after?: string; limit?: number } = {}): Promise<{ cards: DirectCard[]; cursor: string }> {
  requireUser(userId);
  const chat = requireId(chatId);
  const after = parseCursor(options.after ?? "0");
  const own = await pool.query("SELECT 1 FROM direct_chats WHERE id = $1 AND $2 IN (a, b)", [chat, userId]);
  if (!own.rowCount) throw notFound();
  const { rows } = await pool.query<{
    id: string; chat_id: string; seq: string; after_seq: string; kind: CardInput["kind"]; request_id: string | null; receipt_id: string | null;
    intent_id: string | null; created_at: Date;
  }>(
    `SELECT id, chat_id, seq, after_seq, kind, request_id, receipt_id, intent_id, created_at FROM direct_cards
      WHERE chat_id = $1 AND seq > $2 AND (only_user IS NULL OR only_user = $3) ORDER BY seq LIMIT $4`,
    [chat, after, userId, pageLimit(options.limit)]);
  const cards = rows.map((r) => ({
    id: r.id, chatId: r.chat_id, seq: r.seq, afterSeq: r.after_seq, kind: r.kind, requestId: r.request_id, receiptId: r.receipt_id,
    intentId: r.intent_id, createdAt: r.created_at.toISOString(),
  }));
  return { cards, cursor: cards.at(-1)?.seq ?? after };
}
