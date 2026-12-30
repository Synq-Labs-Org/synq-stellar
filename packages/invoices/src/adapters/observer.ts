/**
 * Watches the receiving addresses of issued invoices for transfers and hands each to `observe`, which keeps those that
 * name an invoice. It reads the registry's token events per address from a saved cursor, and saves the cursor only after
 * what came before it was handed over: a restart reads some again, and `observe` writes each once. If the node no longer
 * has the history after the cursor, that is recorded and reported, never skipped silently.
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import { ledgerMs, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { ASSETS } from "@sync-stellar/registry";
import type { Pool } from "pg";
import type { LedgerPort, VerifiedTransfer } from "../ports.ts";

const PAGE = 100;
/** Requests for one address in one pass; the next pass goes on from the saved cursor. */
const PAGES = 20;
/** Of the network's target close time: shorter than a ledger takes, so that a start reckoned from a time is never after it. */
const SHARE_OF_TARGET = 0.8;
/** The ledger a `getEvents` cursor stands at. */
const ledgerOf = (cursor: string) => Number(BigInt(cursor.split("-")[0]!) >> 32n);

export function invoiceObserver({ pool, client, ledger, observe }: {
  pool: Pool; client: ChainClient; ledger: LedgerPort; observe: (transfer: VerifiedTransfer) => Promise<unknown>;
}) {
  const { networkId } = client.network;
  const contracts = ASSETS.map((a) => a.contract!);
  const transfer = xdr.ScVal.scvSymbol("transfer").toXDR("base64");

  async function follow(address: string, since: Date): Promise<string[]> {
    const server = await client.rpc();
    const problems: string[] = [];
    const health = await server.getHealth() as unknown as { latestLedger: number; oldestLedger: number };
    const saved = (await pool.query<{ cursor: string | null; start_ledger: string }>(
      "SELECT cursor, start_ledger FROM invoice_observer WHERE network_id = $1 AND address = $2", [networkId, address])).rows[0];
    let cursor = saved?.cursor ?? null;
    let start = saved ? Number(saved.start_ledger) : health.latestLedger - Math.ceil((Date.now() - since.getTime()) / (await ledgerMs(client) * SHARE_OF_TARGET));
    const next = cursor ? ledgerOf(cursor) : start;
    if (next <= health.oldestLedger) {
      // Of a new address this is certain only if the node's history could begin after the first invoice; say so either way.
      problems.push(`observer: history from ledger ${next} to ${health.oldestLedger} is gone`);
      cursor = null;
      start = health.oldestLedger + 1;
      await pool.query(
        `INSERT INTO invoice_observer (network_id, address, start_ledger, gap_from, gap_to) VALUES ($1,$2,$3,$4,$3)
         ON CONFLICT (network_id, address) DO UPDATE SET cursor = NULL, start_ledger = $3,
           gap_from = coalesce(invoice_observer.gap_from, $4), gap_to = $3`, [networkId, address, start, Math.max(next, 1)]);
    }
    const filters = [{ type: "contract" as const, contractIds: contracts, topics: [[transfer, "*", Address.fromString(address).toScVal().toXDR("base64"), "*"]] }];
    for (let page = 0; page < PAGES; page++) {
      const found = await server.getEvents({ filters, limit: PAGE, ...(cursor ? { cursor } : { startLedger: start }) });
      for (const txHash of new Set(found.events.map((e) => e.txHash))) {
        const read = await ledger.lookup(txHash, null);
        // An event the node cannot show a transaction for: stop here and read it again.
        if (read.state === "NOT_FOUND") throw new Refusal("READ_UNAVAILABLE");
        if (read.state !== "CONFIRMED") continue;
        for (const moved of read.transfers.filter((t) => t.to === address)) {
          try {
            await observe(moved);
          } catch (error) {
            // Already recorded with other facts, or for a stored invoice that was changed: told of it, and not to stop
            // everything after it.
            if (!(error instanceof Refusal && (error.code === "PAYMENT_CONFLICT" || error.code === "INVOICE_TAMPERED"))) throw error;
            problems.push(`observer: ${error.code} ${txHash}`);
          }
        }
      }
      const moved = found.cursor !== cursor;
      cursor = found.cursor;
      await pool.query(
        `INSERT INTO invoice_observer (network_id, address, start_ledger, cursor) VALUES ($1,$2,$3,$4)
         ON CONFLICT (network_id, address) DO UPDATE SET cursor = $4`, [networkId, address, start, cursor]);
      if (!moved || !cursor || (found.events.length < PAGE && ledgerOf(cursor) >= found.latestLedger)) break;
    }
    return problems;
  }

  /** One pass over every receiving address. Returns what could not be done, for the log. */
  return async function pass(): Promise<string[]> {
    const { rows } = await pool.query<{ address: string; since: Date }>(
      `SELECT recipient_address AS address, min(issued_at) AS since FROM invoices
        WHERE network_id = $1 AND recipient_address IS NOT NULL GROUP BY recipient_address ORDER BY random() LIMIT 200`, [networkId]);
    const problems: string[] = [];
    for (const row of rows) {
      try {
        problems.push(...await follow(row.address, row.since));
      } catch (error) {
        problems.push(`observer: ${error instanceof Refusal ? error.code : "UNAVAILABLE"}`);
      }
    }
    return problems;
  };
}
