/**
 * Invoices paid from another chain (migration 0025, packages/funding). The arrival side burns, mints and settles; what is
 * here reads its records: whether money is on its way, and which confirmed credits an invoice has not yet counted.
 */
import type { Db } from "./businesses.ts";

/**
 * Whether money for this invoice is on its way from another chain: a burn proven to be for it, whose receiver can still
 * pay, or a credit not yet written against the invoice. A burn nobody has proven blocks nothing.
 */
export async function bridgeUnderway(db: Db, invoice: { id: string; reference: string | null }, now: number): Promise<string | null> {
  if (!invoice.reference) return null;
  const { rows } = await db.query<{ until: string }>(
    `SELECT a.expires_at AS until FROM bridge_arrivals a WHERE a.kind = 'INVOICE' AND a.claim_id = $1 AND (
       EXISTS (SELECT 1 FROM bridge_claims k JOIN bridge_credits c ON c.message_hash = k.message_hash WHERE k.arrival_id = a.id
                 AND NOT EXISTS (SELECT 1 FROM invoice_payments p WHERE p.invoice_id = $3 AND p.tx_hash = c.tx_hash))
       OR (a.expires_at > $2
         AND EXISTS (SELECT 1 FROM bridge_sources s WHERE s.arrival_id = a.id AND s.state IN ('SENT','CLAIMED','MINTED'))
         AND NOT EXISTS (SELECT 1 FROM bridge_claims k WHERE k.arrival_id = a.id AND k.state IN ('RECOVERY_REQUIRED','CREDITED')))
     ) ORDER BY a.expires_at DESC LIMIT 1`, [invoice.reference, Math.floor(now / 1000), invoice.id]);
  return rows[0] ? new Date(Number(rows[0].until) * 1000).toISOString() : null;
}

/**
 * Until when money already burned elsewhere for this invoice could still be pushed to the merchant: its receiver was
 * created, has not expired, and has not paid or given anything back.
 */
export async function bridgeLate(db: Db, reference: string | null, now: number): Promise<string | null> {
  if (!reference) return null;
  const { rows } = await db.query<{ until: string }>(
    `SELECT a.expires_at AS until FROM bridge_arrivals a WHERE a.kind = 'INVOICE' AND a.claim_id = $1 AND a.receiver_at IS NOT NULL
       AND a.expires_at > $2 AND a.note IS DISTINCT FROM 'PAID_WITHOUT_CLAIM'
       AND NOT EXISTS (SELECT 1 FROM bridge_recoveries r WHERE r.arrival_id = a.id)
       AND NOT EXISTS (SELECT 1 FROM bridge_credits c WHERE c.claim_id = a.claim_id)
     ORDER BY a.expires_at DESC LIMIT 1`, [reference, Math.floor(now / 1000)]);
  return rows[0] ? new Date(Number(rows[0].until) * 1000).toISOString() : null;
}

/** For each of these transactions that a bridge credit is, the payer's refund address: money goes back there. */
export async function bridgeRefunds(db: Db, txHashes: readonly string[]): Promise<Map<string, string>> {
  const { rows } = await db.query<{ tx_hash: string; recovery: string }>(
    `SELECT c.tx_hash, a.recovery FROM bridge_credits c JOIN bridge_claims k ON k.message_hash = c.message_hash
       JOIN bridge_arrivals a ON a.id = k.arrival_id WHERE c.tx_hash = ANY($1::text[])`, [txHashes]);
  return new Map(rows.map((r) => [r.tx_hash.trim(), r.recovery]));
}
