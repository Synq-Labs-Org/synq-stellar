import { fileURLToPath } from "node:url";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool } from "@sync-stellar/ledger/db";
import { migrate } from "@sync-stellar/ledger/migrate";
import type { VaultLocks, VaultRef } from "../locks.ts";
import type { LineageStore } from "../supervisor.ts";
import { TraceSchema, type Trace } from "../trace.ts";

/** Uses the ledger's migration table; safe to call on every start. */
export const migrateSupervisor = (pool: Pool): Promise<string[]> =>
  migrate(pool, fileURLToPath(new URL("../../migrations/", import.meta.url)));

export function createVaultLocks(pool: Pool): VaultLocks {
  return {
    async generation({ networkId, vault }: VaultRef) {
      const { rows } = await pool.query<{ generation: string }>(
        "SELECT generation FROM supervisor_vaults WHERE network_id = $1 AND vault = $2", [networkId, vault]);
      return BigInt(rows[0]?.generation ?? 0);
    },
    async claim(c) {
      await withTransaction(pool, async (db) => {
        await db.query("INSERT INTO supervisor_vaults (network_id, vault) VALUES ($1,$2) ON CONFLICT DO NOTHING", [c.networkId, c.vault]);
        // Every claim and settle of one vault queues on this row.
        const { rows } = await db.query<{ generation: string; settled_ledger: string }>(
          "SELECT generation, settled_ledger FROM supervisor_vaults WHERE network_id = $1 AND vault = $2 FOR UPDATE",
          [c.networkId, c.vault]);
        const row = rows[0]!;
        if (BigInt(row.generation) !== c.generation || c.ledgerFrom < Number(row.settled_ledger)) {
          throw new Refusal("STALE_SNAPSHOT");
        }
        // Only an untaken plan expires. A taken one may have reached the chain and waits for reconciliation.
        await db.query(
          "UPDATE supervisor_claims SET state = 'ABANDONED' WHERE network_id = $1 AND vault = $2 AND state = 'PLANNED' AND expires_at <= clock_timestamp()",
          [c.networkId, c.vault]);
        const open = await db.query(
          "SELECT 1 FROM supervisor_claims WHERE network_id = $1 AND vault = $2 AND state IN ('PLANNED','EXECUTING')",
          [c.networkId, c.vault]);
        if (open.rowCount) throw new Refusal("VAULT_BUSY");
        const inserted = await db.query(
          `INSERT INTO supervisor_claims (task_id, network_id, vault, snapshot_hash, generation, state, expires_at)
           VALUES ($1,$2,$3,$4,$5,'PLANNED', clock_timestamp() + make_interval(secs => $6)) ON CONFLICT (task_id) DO NOTHING`,
          [c.taskId, c.networkId, c.vault, c.snapshotHash, c.generation.toString(), c.ttlMs / 1000]);
        if (!inserted.rowCount) throw new Refusal("TASK_DUPLICATE");
      });
    },
    async begin(taskId) {
      const r = await pool.query(
        "UPDATE supervisor_claims SET state = 'EXECUTING' WHERE task_id = $1 AND state = 'PLANNED' AND expires_at > clock_timestamp()", [taskId]);
      if (!r.rowCount) throw new Refusal("CLAIM_NOT_OPEN");
    },
    async settle(taskId, ledger) {
      await withTransaction(pool, async (db) => {
        const found = await db.query<{ network_id: string; vault: string }>(
          "SELECT network_id, vault FROM supervisor_claims WHERE task_id = $1", [taskId]);
        const ref = found.rows[0];
        if (!ref) throw new Refusal("CLAIM_NOT_OPEN");
        await db.query("SELECT 1 FROM supervisor_vaults WHERE network_id = $1 AND vault = $2 FOR UPDATE", [ref.network_id, ref.vault]);
        const r = await db.query("UPDATE supervisor_claims SET state = 'SETTLED' WHERE task_id = $1 AND state = 'EXECUTING'", [taskId]);
        if (!r.rowCount) throw new Refusal("CLAIM_NOT_OPEN");
        await db.query(
          "UPDATE supervisor_vaults SET generation = generation + 1, settled_ledger = greatest(settled_ledger, $3) WHERE network_id = $1 AND vault = $2",
          [ref.network_id, ref.vault, ledger]);
      });
    },
    async abandon(taskId) {
      await pool.query("UPDATE supervisor_claims SET state = 'ABANDONED' WHERE task_id = $1 AND state = 'PLANNED'", [taskId]);
    },
  };
}

export function createLineageStore(pool: Pool): LineageStore {
  return {
    async save(records) {
      await withTransaction(pool, async (db) => {
        // Records arrive parents first. Identity, role and capabilities never change after the first write.
        for (const r of records) {
          const done = await db.query(
            `INSERT INTO supervisor_tasks AS t (task_id, parent_id, root_id, role, depth, capabilities, status, reason, tool_calls, cost_units, duration_ms)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (task_id) DO UPDATE SET status = $7, reason = $8, tool_calls = $9, cost_units = $10, duration_ms = $11
             WHERE t.root_id = $3 AND t.role = $4 AND t.capabilities = $6 AND (t.status = 'RUNNING' OR t.status = $7)`,
            [r.taskId, r.parentId, r.rootId, r.role, r.depth, r.capabilities, r.status, r.reason, r.toolCalls, r.costUnits, r.durationMs]);
          if (!done.rowCount) throw new Refusal("TASK_DUPLICATE");
        }
      });
    },
  };
}

export async function putTrace(pool: Pool, ref: VaultRef, trace: Trace): Promise<void> {
  const body = TraceSchema.parse(trace);
  await pool.query("INSERT INTO supervisor_traces (task_id, network_id, vault, body) VALUES ($1,$2,$3,$4)",
    [body.taskId, ref.networkId, ref.vault, JSON.stringify(body)]);
}

/** The caller must have checked that the reader is a member of the vault's group. */
export async function listTraces(pool: Pool, ref: VaultRef, limit = 50): Promise<Trace[]> {
  const { rows } = await pool.query<{ body: unknown }>(
    "SELECT body FROM supervisor_traces WHERE network_id = $1 AND vault = $2 ORDER BY created_at DESC LIMIT $3",
    [ref.networkId, ref.vault, limit]);
  return rows.map((r) => TraceSchema.parse(r.body));
}
