/** A chat's cards with what each shows now, read from the request and the receipt. Nothing is copied into the card. */
import { readCards } from "@sync-stellar/conversation";
import type { Pool } from "pg";
import { OWN_RECEIPTS, receiptView, type ReceiptRow, type ReceiptView } from "./receipts.ts";
import { viewsOf, type RequestRow, type RequestView } from "./requests.ts";

export interface CardView {
  readonly id: string;
  readonly seq: string;
  readonly afterSeq: string;
  readonly kind: "REQUEST" | "PAYMENT_SENT" | "PAYMENT_RECEIVED" | "PAYMENT_FAILED";
  readonly createdAt: string;
  readonly request: RequestView | null;
  readonly receipt: ReceiptView | null;
  /** The viewer's own intent, on their failed payment. */
  readonly intentId: string | null;
}

export async function chatCards(pool: Pool, userId: string, chatId: string, options: { after?: string; limit?: number } = {}): Promise<{ cards: CardView[]; cursor: string }> {
  const { cards, cursor } = await readCards(pool, userId, chatId, options);
  const ids = (pick: (c: (typeof cards)[number]) => string | null) => cards.map(pick).filter((v): v is string => v !== null);
  const { rows: asked } = await pool.query<RequestRow>(
    "SELECT *, atoms::text AS atoms FROM payment_requests WHERE id = ANY($1::uuid[]) AND $2 IN (requester, payer)", [ids((c) => c.requestId), userId]);
  const requests = new Map((await viewsOf(pool, userId, asked)).map((r) => [r.id, r]));
  const { rows: paid } = await pool.query<ReceiptRow>(`${OWN_RECEIPTS} AND t.id = ANY($2::uuid[])`, [userId, ids((c) => c.receiptId)]);
  const receipts = new Map(paid.map((r) => [r.id, receiptView(userId, r)]));
  return {
    cursor,
    cards: cards.map((c) => {
      const receipt = c.receiptId ? receipts.get(c.receiptId) ?? null : null;
      const request = c.requestId ? requests.get(c.requestId) ?? null : null;
      return {
        id: c.id, seq: c.seq, afterSeq: c.afterSeq, createdAt: c.createdAt, request, receipt,
        kind: c.kind !== "PAYMENT" ? c.kind : receipt?.direction === "SENT" ? "PAYMENT_SENT" : "PAYMENT_RECEIVED",
        intentId: c.kind === "PAYMENT_FAILED" && request?.direction !== "OUTGOING" ? c.intentId : null,
      };
    }),
  };
}
