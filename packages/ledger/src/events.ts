import type { EventPage } from "@sync-stellar/chain-stellar";
import { withTransaction, type Pool, type Queryable } from "./db.ts";

export interface StoredCursor { cursor: string; ledger: number; gapDetected: boolean }

export async function readCursor(db: Queryable, name: string): Promise<StoredCursor | null> {
  const { rows } = await db.query("SELECT cursor, ledger, gap_detected FROM cursors WHERE name = $1", [name]);
  return rows[0] ? { cursor: rows[0].cursor, ledger: Number(rows[0].ledger), gapDetected: rows[0].gap_detected } : null;
}

/**
 * Stores a page and advances the cursor atomically; replaying a page inserts nothing. A gap is recorded
 * without moving the cursor and stays set until an operator clears it with `clearGap` after backfill.
 */
export async function recordEventPage(pool: Pool, name: string, networkId: string, page: EventPage): Promise<number> {
  return withTransaction(pool, async (client) => {
    if (page.gap) {
      await client.query(
        `INSERT INTO cursors (name, cursor, ledger, gap_detected) VALUES ($1, '', $2, true)
         ON CONFLICT (name) DO UPDATE SET gap_detected = true, updated_at = now()`,
        [name, page.gap.fromLedger]);
      return 0;
    }
    let inserted = 0;
    for (const e of page.events) {
      const result = await client.query(
        "INSERT INTO chain_events (network_id, event_id, contract, ledger, tx_hash, kind, body) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
        [networkId, e.eventId, e.contract, e.ledger, e.txHash, e.kind, JSON.stringify(e.body)]);
      inserted += result.rowCount ?? 0;
    }
    if (page.next) {
      await client.query(
        `INSERT INTO cursors (name, cursor, ledger) VALUES ($1, $2, $3)
         ON CONFLICT (name) DO UPDATE SET cursor = $2, ledger = $3, updated_at = now() WHERE cursors.ledger <= $3`,
        [name, page.next.cursor, page.next.ledger]);
    }
    return inserted;
  });
}

export async function clearGap(db: Queryable, name: string): Promise<void> {
  await db.query("UPDATE cursors SET gap_detected = false, updated_at = now() WHERE name = $1", [name]);
}
