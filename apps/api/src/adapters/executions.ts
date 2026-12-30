import type { Pool } from "pg";
import { transactionSchema, type Execution, type Transaction, type TransactionState } from "@sync-stellar/schemas";
import type { ExecutionReadsPort } from "../ports.ts";

interface Row {
  id: string; group_id: string; kind: string; state: TransactionState; tx_hash: string | null;
  effect: Record<string, unknown> | null; denial_code: string | null; updated_at: Date;
}

const FINALITY: Record<TransactionState, "PENDING" | "CONFIRMED" | "FAILED" | "UNKNOWN"> = {
  PROPOSED: "PENDING", VALIDATED: "PENDING", RESERVED: "PENDING", SIMULATED: "PENDING", SIGNED_PERSISTED: "PENDING", SUBMITTED: "PENDING",
  CONFIRMED: "CONFIRMED", RECONCILED: "CONFIRMED", REJECTED: "FAILED", FAILED: "FAILED", UNKNOWN: "UNKNOWN",
};

export function transactionOf(row: { state: TransactionState; txHash: string | null; effect: Record<string, unknown> | null }): Transaction {
  const ledger = row.effect?.ledger;
  return transactionSchema.parse({ finality: FINALITY[row.state], state: row.state, txHash: row.txHash, ledger: typeof ledger === "number" ? ledger : null });
}

/**
 * Member-scoped reads of the durable execution records; someone who left an asset group still reads what they sent there. Signed bytes and expectations are never selected. */
export function executionReadsPort(pool: Pool): ExecutionReadsPort {
  const reads: ExecutionReadsPort = {
    async byOperation(userId, operationId) {
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM executions WHERE action_key = 'sponsor:' || $1::text || ':' || $2::text", [userId, operationId]);
      return rows[0] ? reads.get(userId, rows[0].id) : null;
    },
    async get(userId, executionId): Promise<Execution | null> {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(executionId)) return null;
      const result = await pool.query<Row>(
        `SELECT e.id, e.group_id, e.kind, e.state, e.tx_hash, e.effect, e.denial_code, e.updated_at FROM executions e
           LEFT JOIN memberships m ON m.group_id = e.group_id AND m.user_id = $2 AND m.status = 'ACTIVE'
          WHERE e.id = $1 AND (m.user_id IS NOT NULL
            OR (e.action_key LIKE 'sponsor:' || $2::text || ':%' AND EXISTS (SELECT 1 FROM asset_groups a WHERE a.group_id = e.group_id)))`,
        [executionId, userId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        executionId: row.id, groupId: row.group_id, kind: row.kind,
        transaction: transactionOf({ state: row.state, txHash: row.tx_hash, effect: row.effect }),
        denialCode: row.denial_code, effect: row.effect, updatedAt: row.updated_at.toISOString(),
      };
    },
  };
  return reads;
}
