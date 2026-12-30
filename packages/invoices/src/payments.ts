/**
 * Every confirmed transfer towards an invoice is written here, once, and nowhere else does an invoice become paid. One
 * pays it only when it is exactly the asset and amount, to exactly the signed address, in time, while the invoice is
 * open and unpaid, and tied to it. Anything else is kept with the reason, for the business to deal with.
 *
 * The router keeps its receipts per payer, so the ledger does not stop two payers paying one invoice. The second one is
 * recorded as DUPLICATE.
 */
import { randomUUID } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction } from "@sync-stellar/ledger";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { PaymentException } from "./wire.ts";

export interface InvoiceRow {
  id: string; business_id: string; number: number; revision: number; replaces: string | null; client_key: string; network_id: string;
  asset_id: string; atoms: string; title: string; details: string | null; ttl_seconds: number; created_at: Date;
  state: "DRAFT" | "ISSUED" | "PAID" | "VOID"; pending: string | null; descriptor: string | null; descriptor_hash: string | null;
  reference: string | null; issued_by: string | null; proof: Record<string, string> | null; recipient_address: string | null;
  issued_at: Date | null; expires_at: Date | null;
}
export const INVOICE = "SELECT *, atoms::text AS atoms FROM invoices";
export interface PaymentRow {
  id: string; invoice_id: string; tx_hash: string | null; op_index: number; intent_id: string | null; ledger: string; paid_at: Date;
  from_address: string; to_address: string; asset_id: string; atoms: string; settles: boolean; exception: PaymentException | null;
  resolution: "ACCEPTED" | "REFUNDED" | "KEPT" | null; refund_tx_hash: string | null; note: string | null;
}
export const PAYMENT = "SELECT *, atoms::text AS atoms FROM invoice_payments";

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const atoms = z.string().regex(/^[1-9][0-9]{0,38}$/);
export const transferSchema = z.strictObject({
  networkId: hex32, txHash: hex32, opIndex: z.number().int().min(0).max(99), ledger: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  closedAt: z.iso.datetime(), from: z.string().min(1).max(100), to: z.string().min(1).max(100), assetId: z.string().min(1).max(300), atoms,
  memoHash: hex32.nullable(),
});

/** One transfer, from the engine's receipt or from the ledger by hash. */
export interface Arrived {
  readonly networkId: string;
  readonly txHash: string | null;
  readonly opIndex: number;
  readonly intentId: string | null;
  readonly ledger: number;
  readonly paidAt: string;
  readonly payer: string | null;
  readonly from: string;
  readonly to: string;
  readonly assetId: string;
  readonly atoms: string;
}

function why(a: Arrived, invoice: InvoiceRow, settled: boolean, bound: boolean): PaymentException | null {
  if (a.to !== invoice.recipient_address) return "WRONG_RECIPIENT";
  if (a.assetId !== invoice.asset_id) return "WRONG_ASSET";
  if (settled) return "DUPLICATE";
  if (a.atoms !== invoice.atoms) return BigInt(a.atoms) < BigInt(invoice.atoms) ? "UNDER" : "OVER";
  if (invoice.state === "VOID") return "AFTER_VOID";
  if (Date.parse(a.paidAt) > invoice.expires_at!.getTime()) return "LATE";
  return bound ? null : "UNBOUND";
}

/**
 * Writes a confirmed transfer against an issued invoice. Telling it again changes nothing; the same transfer with other
 * facts, or for another invoice, is refused. `bound` is false when only the business says it was meant for this one.
 * `intact` throws for a stored invoice that no longer says what was signed: nothing marks such a one paid.
 */
export async function arrive(
  pool: Pool, invoiceId: string, a: Arrived, bound: boolean, intact: (invoice: InvoiceRow) => unknown,
): Promise<{ paymentId: string }> {
  return withTransaction(pool, async (client) => {
    const invoice = (await client.query<InvoiceRow>(`${INVOICE} WHERE id = $1 FOR UPDATE`, [invoiceId])).rows[0]!;
    // The engine knows a payment by its intent and a reading of the ledger by its place in the transaction. The same
    // movement told once each way is one payment.
    const known = async (db: PoolClient) => (await db.query<PaymentRow>(
      `${PAYMENT} WHERE network_id = $1 AND ((tx_hash = $2 AND op_index = $3) OR intent_id = $4
         OR (tx_hash = $2 AND (intent_id IS NULL) <> ($4::text IS NULL) AND from_address = $5 AND to_address = $6 AND asset_id = $7 AND atoms = $8::numeric))`,
      [a.networkId, a.txHash, a.opIndex, a.intentId, a.from, a.to, a.assetId, a.atoms])).rows[0];
    const same = await known(client);
    if (same) {
      if (same.invoice_id !== invoiceId || same.from_address !== a.from || same.to_address !== a.to || same.asset_id !== a.assetId || same.atoms !== a.atoms) {
        throw new Refusal("PAYMENT_CONFLICT");
      }
      await release(client, invoiceId, a);
      return { paymentId: same.id };
    }
    const settled = Boolean((await client.query("SELECT 1 FROM invoice_payments WHERE invoice_id = $1 AND settles", [invoiceId])).rowCount);
    const exception = why(a, invoice, settled, bound);
    // Matched against the stored columns, so those must still be the signed ones before the money counts.
    if (exception === null) intact(invoice);
    const paymentId = randomUUID();
    await client.query(
      `INSERT INTO invoice_payments (id, invoice_id, network_id, tx_hash, op_index, intent_id, ledger, paid_at, payer, from_address,
         to_address, asset_id, atoms, settles, exception) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [paymentId, invoiceId, a.networkId, a.txHash, a.opIndex, a.intentId, a.ledger, a.paidAt, a.payer, a.from, a.to, a.assetId, a.atoms,
        exception === null, exception]);
    if (exception === null) await client.query("UPDATE invoices SET state = 'PAID' WHERE id = $1", [invoiceId]);
    await release(client, invoiceId, a);
    return { paymentId };
  }).catch((error: unknown) => {
    // Another call wrote the same transaction for another invoice.
    if (/^invoice_payments_network_id_/.test((error as { constraint?: string }).constraint ?? "")) throw new Refusal("PAYMENT_CONFLICT");
    throw error;
  });
}

/** The attempt this transfer is the result of is over. */
const release = (db: PoolClient, invoiceId: string, a: Arrived) => db.query(
  `UPDATE invoice_attempts SET released_at = now(), outcome = 'PAID'
     WHERE invoice_id = $1 AND released_at IS NULL AND (intent_id = $2 OR tx_hash = $3)`, [invoiceId, a.intentId, a.txHash]);
