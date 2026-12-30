/**
 * The workflow worker's durable chores. Every one reads its work from Postgres, so a process that dies anywhere in
 * between picks it up again: nothing is remembered only in memory, and nothing here signs or sends.
 */
import { pollEvents, type ChainClient, type ExecutionRecord, type ExecutionStore } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Funding } from "@sync-stellar/funding";
import { syncMandates, type Pool } from "@sync-stellar/ledger";

type Log = (line: string) => void;
const code = (error: unknown) => (error instanceof Refusal ? error.code : "PROVIDER_ERROR");

export interface Starters {
  funding(intentId: string): Promise<unknown>;
  execution(actionKey: string): Promise<unknown>;
}

/** Starts the workflow for each queued row. Starting twice joins the same run, so a crash before the mark is harmless. */
export async function dispatchWork(pool: Pool, start: Starters, log: Log = () => {}): Promise<number> {
  const { rows } = await pool.query<{ id: string; kind: "FUNDING" | "EXECUTION"; key: string }>(
    "SELECT id, kind, key FROM work_outbox WHERE started_at IS NULL ORDER BY id LIMIT 100");
  let started = 0;
  for (const row of rows) {
    try {
      await (row.kind === "FUNDING" ? start.funding(row.key) : start.execution(row.key));
      await pool.query("UPDATE work_outbox SET started_at = now() WHERE id = $1", [row.id]);
      started++;
    } catch (error) {
      log(`work ${row.id} not started ${code(error)}`);
    }
  }
  return started;
}

/**
 * Looks up, by hash, every unresolved transaction the execution worker does not own. `reconcile` is a pipeline's
 * reconcileById with no signer: it can close a row but never resend one.
 */
export async function reconcileOpen(pool: Pool, reconcile: (id: string) => Promise<ExecutionRecord>, log: Log = () => {}): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM executions WHERE kind <> 'AGENT_EXECUTE' AND state IN ('SIGNED_PERSISTED','SUBMITTED','UNKNOWN') ORDER BY updated_at LIMIT 50");
  for (const { id } of rows) {
    try {
      await reconcile(id);
    } catch (error) {
      log(`execution ${id} still open ${code(error)}`);
    }
    // To the back of the queue: rows nothing can settle must not keep the others from being looked at.
    await pool.query("UPDATE executions SET updated_at = now() WHERE id = $1 AND state IN ('SIGNED_PERSISTED','SUBMITTED','UNKNOWN')", [id]);
  }
}

/**
 * A crash during preparation leaves a row that nothing may ever resume, with its quota still reserved. Nothing was sent.
 * Taking the source's lane proves no process is preparing it now.
 */
export async function closeAbandoned(pool: Pool, store: Pick<ExecutionStore, "get" | "transition" | "withLane">, log: Log = () => {}): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM executions WHERE kind <> 'AGENT_EXECUTE' AND state IN ('PROPOSED','VALIDATED','RESERVED','SIMULATED')
       AND expected ? 'source' AND updated_at < now() - interval '10 minutes' ORDER BY updated_at LIMIT 50`);
  for (const { id } of rows) {
    try {
      const seen = await store.get(id);
      await store.withLane(seen.expected.source as string, async () => {
        const current = await store.get(id);
        if (current.version === seen.version) await store.transition(id, current.version, "REJECTED", { denialCode: "ABANDONED" });
      });
    } catch (error) {
      log(`execution ${id} not closed ${code(error)}`);
    }
  }
}

/** A member's confirmed NATIVE deposit operation names its intent; the hash is what its vault event is matched by. */
export async function recordDeposits(pool: Pool, funding: Pick<Funding, "recordDepositTx">, log: Log = () => {}): Promise<void> {
  const { rows } = await pool.query<{ subject: string; tx_hash: string }>(
    `SELECT o.subject, e.tx_hash FROM operations o
       JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
       JOIN deposit_intents d ON d.id = o.subject
      WHERE o.kind = 'DEPOSIT' AND e.state IN ('CONFIRMED','RECONCILED') AND d.credit_tx IS NULL
        AND COALESCE(d.body->'progress'->>'depositTx', '') <> e.tx_hash`);
  for (const row of rows) {
    try {
      await funding.recordDepositTx(row.subject, row.tx_hash);
    } catch (error) {
      // Not ready yet: the funding workflow marks it, and the next pass records it.
      log(`deposit ${row.subject} not recorded ${code(error)}`);
    }
  }
}

/** Feeds confirmed transfers of the asset to funding, in order, from a stored cursor. A retention gap is recorded. */
export async function watchTransfers(
  pool: Pool, client: ChainClient, funding: Pick<Funding, "observeTransfers">, asset: string, log: Log = () => {},
): Promise<void> {
  const name = `transfers:${asset}`;
  const open = await pool.query("SELECT 1 FROM deposit_intents WHERE credit_tx IS NULL AND expires_at > now() - interval '1 day' LIMIT 1");
  const stored = (await pool.query<{ cursor: string; ledger: string }>("SELECT cursor, ledger FROM cursors WHERE name = $1", [name])).rows[0];
  if (!open.rowCount && !stored) return;
  let cursor = stored && stored.cursor !== "" ? { cursor: stored.cursor, ledger: Number(stored.ledger) } : undefined;
  let startLedger = cursor ? undefined : stored ? Number(stored.ledger) : Math.max(1, (await (await client.rpc()).getLatestLedger()).sequence - 100);
  const save = (value: string, ledger: number, gap: boolean) => pool.query(
    `INSERT INTO cursors (name, cursor, ledger, gap_detected) VALUES ($1,$2,$3,$4)
       ON CONFLICT (name) DO UPDATE SET cursor = $2, ledger = $3, gap_detected = cursors.gap_detected OR $4`, [name, value, ledger, gap]);
  for (let page = 0; page < 20; page++) {
    const found = await pollEvents(client, { contracts: [asset], ...(cursor ? { cursor } : { startLedger: startLedger! }) });
    if (found.gap) {
      log(`transfer events from ledger ${found.gap.fromLedger} are no longer retained; resuming at ${found.gap.oldestLedger}`);
      // A margin, or the oldest retained ledger has moved past it again before the next pass.
      await save("", found.gap.oldestLedger + 100, true);
      return;
    }
    await funding.observeTransfers(asset, found.events);
    await save(found.next!.cursor, found.next!.ledger, false);
    if (!found.events.length || found.next!.cursor === cursor?.cursor) return;
    cursor = found.next!;
    startLedger = undefined;
  }
}

/** Mandate rows that can still change on chain without anyone calling the API. */
export async function syncGroups(pool: Pool, client: ChainClient, log: Log = () => {}): Promise<void> {
  const { rows } = await pool.query<{ group_id: string }>(
    `SELECT DISTINCT group_id FROM mandates WHERE state IN ('DRAFT','AWAITING_APPROVAL','APPROVED','ACTIVE','PAUSED')
       OR (state = 'REJECTED' AND (params->>'approvalDeadline')::bigint > extract(epoch FROM now()))`);
  for (const { group_id: groupId } of rows) {
    try {
      await syncMandates(pool, client, groupId);
    } catch (error) {
      log(`group ${groupId} not read ${code(error)}`);
    }
  }
}
