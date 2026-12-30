import { randomUUID } from "node:crypto";
import { settlementFor, TRANSITIONS, type ExecutionRecord, type ExecutionState, type ExecutionStore, type TransitionPatch } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { assertLocksHeld, withAdvisoryLock, withTransaction, type Pool, type Queryable } from "./db.ts";
import { bytesAreSettled, readSignedBytes, SignedBytesError, signedBytesCipher, type SignedBytesCipher } from "./signed-bytes.ts";
import { reserve, settleQuota, type HeldReservation } from "./sponsor-usage.ts";

interface Row {
  id: string; action_key: string; kind: string; state: ExecutionState; version: number; attempts: number; tx_hash: string | null;
  signed_xdr: string | null; valid_until: Date | null; expected: Record<string, unknown>; effect: Record<string, unknown> | null; denial_code: string | null;
}

const toRecord = (cipher: SignedBytesCipher | null) => (r: Row): ExecutionRecord => ({
  id: r.id, actionKey: r.action_key, kind: r.kind, state: r.state, version: r.version, attempts: r.attempts, txHash: r.tx_hash,
  signedXdr: r.signed_xdr === null ? null : readSignedBytes(cipher, r.signed_xdr, r.id, r.tx_hash!), validUntil: r.valid_until ? Math.floor(r.valid_until.getTime() / 1000) : null,
  expected: r.expected, effect: r.effect, denialCode: r.denial_code,
});

/** A step towards a send is taken only while the lane lock it relies on is still ours. */
const NEEDS_LANE: readonly ExecutionState[] = ["SIMULATED", "SIGNED_PERSISTED", "SUBMITTED"];

export function createExecutionStore(pool: Pool, cipher: SignedBytesCipher | null = signedBytesCipher()): ExecutionStore {
  const record = toRecord(cipher);
  const select = async (db: Queryable, where: string, values: unknown[]): Promise<ExecutionRecord[]> =>
    (await db.query<Row>(`SELECT * FROM executions WHERE ${where}`, values)).rows.map(record);
  return {
    async open({ actionKey, kind, expected, groupId, planId }) {
      await pool.query(
        `INSERT INTO executions (id, action_key, group_id, plan_id, kind, state, expected) VALUES ($1, $2, $3, $4, $5, 'PROPOSED', $6)
         ON CONFLICT (action_key) DO NOTHING`,
        [randomUUID(), actionKey, groupId ?? null, planId ?? null, kind, JSON.stringify(expected)]);
      return (await select(pool, "action_key = $1", [actionKey]))[0]!;
    },

    async get(id) {
      const found = (await select(pool, "id = $1", [id]))[0];
      if (!found) throw new Refusal("EXECUTION_NOT_FOUND", { executionId: id });
      return found;
    },

    async transition(id: string, fromVersion: number, to: ExecutionState, patch: TransitionPatch = {}) {
      if (NEEDS_LANE.includes(to)) await assertLocksHeld();
      return withTransaction(pool, async (client) => {
        const current = (await select(client, "id = $1 FOR UPDATE", [id]))[0];
        if (!current || current.version !== fromVersion) throw new Refusal("STALE_EXECUTION", { executionId: id });
        if (!TRANSITIONS[current.state].includes(to)) throw new Refusal("ILLEGAL_TRANSITION", { from: current.state, to });

        const expected = { ...current.expected };
        let held = expected.sponsor as HeldReservation | undefined;
        if (patch.reservation) {
          // A resumed preparation replaces its earlier reservation instead of adding a second one.
          if (held && !held.settled) await settleQuota(client, held, 0n, true);
          held = await reserve(client, id, patch.reservation);
        }
        // Without a receipt the fee is unknown where the transaction may have been included: confirmed by other means,
        // or past its bound with no proof either way. Elsewhere a missing fee means nothing was charged.
        const charged = patch.effect?.feeCharged;
        const unknown = charged === undefined && (to === "CONFIRMED" || to === "RECONCILED" || patch.denialCode === "EXPIRED_NONCE_UNUSED");
        // A row whose second send ends without a receipt has still paid for its first.
        const fee = unknown ? null : BigInt(String(charged ?? current.effect?.feeCharged ?? "0"));
        const settlement = settlementFor(current.state, to, fee);
        if (held && !held.settled && settlement) {
          await settleQuota(client, held, settlement.actualStroops, settlement.releaseOperation);
          held = { ...held, settled: true };
        }
        if (held) expected.sponsor = held;

        let sealed: string | null = null;
        if (patch.signedXdr) {
          if (!cipher) throw new SignedBytesError("SIGNED_BYTES_KEY_MISSING", id);
          sealed = cipher.seal(patch.signedXdr, id, patch.txHash ?? current.txHash!);
        }
        const settled = bytesAreSettled(current.kind, to, patch.denialCode);

        const { rows } = await client.query<Row>(
          `UPDATE executions SET state = $2, version = version + 1, updated_at = now(),
             tx_hash = COALESCE($3, tx_hash), signed_xdr = CASE WHEN $11 THEN NULL ELSE COALESCE($4, signed_xdr) END, valid_until = COALESCE(to_timestamp($5::bigint), valid_until),
             effect = COALESCE($6::jsonb, effect), denial_code = CASE WHEN $7 THEN $8 ELSE denial_code END,
             attempts = attempts + $9, expected = $10::jsonb
           WHERE id = $1 RETURNING *`,
          [id, to, patch.txHash ?? null, sealed, patch.validUntil ?? null, patch.effect ? JSON.stringify(patch.effect) : null,
            patch.denialCode !== undefined, patch.denialCode ?? null, patch.attempt ? 1 : 0, JSON.stringify(expected), settled]);
        return record(rows[0]!);
      });
    },

    listUnresolved: (source) => select(pool, "state IN ('SIGNED_PERSISTED','SUBMITTED','UNKNOWN') AND expected->>'source' = $1 ORDER BY updated_at", [source]),

    withLane: (source, fn) => withAdvisoryLock(pool, `sync-stellar:lane:${source}`, fn),
  };
}
