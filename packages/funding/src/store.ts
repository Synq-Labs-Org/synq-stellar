/** Postgres persistence over the 0001 schema. Every change runs under a row lock. */
import { randomUUID } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool, type Queryable } from "@sync-stellar/ledger";
import { intentFromJson, intentToJson, type DepositIntent } from "./intent.ts";
import type { Deposit, Flag, Progress, State } from "./machine.ts";

interface Row {
  id: string; group_id: string; user_id: string; route: string; receiver: string | null; expected_atoms: string; min_shares: string; mandate_hash: string;
  mux_id: string | null; state: State; flags: Flag[]; body: { intent: ReturnType<typeof intentToJson>; progress: Progress; creditLedger?: number };
  credit_tx: string | null; credited_atoms: string | null; credited_shares: string | null;
}

/** The indexed columns must agree with the hashed intent, or the row has been altered. */
function toDeposit(r: Row): Deposit {
  const intent = intentFromJson(r.body.intent);
  if (intent.id !== r.id || intent.groupId !== r.group_id || intent.userId !== r.user_id || intent.route !== r.route || intent.receiver !== r.receiver
    || intent.amount.toString() !== r.expected_atoms || intent.minShares.toString() !== r.min_shares || intent.mandateHash !== r.mandate_hash
    || (intent.muxId?.toString() ?? null) !== r.mux_id) throw new Refusal("INTENT_TAMPERED", { id: r.id });
  return {
    intent, state: r.state, flags: r.flags, progress: r.body.progress,
    credit: r.credit_tx ? { txHash: r.credit_tx, atoms: BigInt(r.credited_atoms!), shares: BigInt(r.credited_shares!), ledger: r.body.creditLedger! } : null,
  };
}

export interface BridgeMessage {
  sourceDomain: number; nonce: string; intentId: string; sourceTx: string; messageHash: string; amountAtoms: bigint; feeAtoms: bigint;
}

export function createFundingStore(pool: Pool) {
  const rows = async (db: Queryable, where: string, values: unknown[]) => (await db.query<Row>(`SELECT * FROM deposit_intents WHERE ${where}`, values)).rows.map(toDeposit);

  return {
    async create(intent: DepositIntent): Promise<Deposit> {
      await pool.query(
        `INSERT INTO deposit_intents (id, group_id, user_id, route, receiver, expected_atoms, min_shares, mandate_hash, mux_id, state, body, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'CREATED',$10,to_timestamp($11::bigint)) ON CONFLICT DO NOTHING`,
        [intent.id, intent.groupId, intent.userId, intent.route, intent.receiver, intent.amount.toString(), intent.minShares.toString(),
          intent.mandateHash, intent.muxId?.toString() ?? null, JSON.stringify({ intent: intentToJson(intent), progress: {} }), intent.expiresAt]);
      // Nothing under this id means the receiver or muxed id already belongs to another intent.
      const stored = (await rows(pool, "id = $1", [intent.id]))[0];
      if (!stored) throw new Refusal("INTENT_CONFLICT", { id: intent.id });
      return stored;
    },

    async get(id: string): Promise<Deposit> {
      const found = (await rows(pool, "id = $1", [id]))[0];
      if (!found) throw new Refusal("INTENT_NOT_FOUND", { id });
      return found;
    },

    byReceiver: async (receiver: string): Promise<Deposit | null> => (await rows(pool, "receiver = $1", [receiver]))[0] ?? null,
    hasVault: async (vault: string): Promise<boolean> => (await pool.query("SELECT 1 FROM deposit_intents WHERE body->'intent'->>'vault' = $1 LIMIT 1", [vault])).rowCount === 1,

    /** Read, decide and write atomically. `fn` must not do I/O. */
    async update<T>(id: string, fn: (d: Deposit) => { deposit: Deposit; result: T }): Promise<{ deposit: Deposit; result: T }> {
      return withTransaction(pool, async (client) => {
        const current = (await rows(client, "id = $1 FOR UPDATE", [id]))[0];
        if (!current) throw new Refusal("INTENT_NOT_FOUND", { id });
        const next = fn(current);
        if (next.deposit !== current) {
          const c = next.deposit.credit;
          await client.query(
            `UPDATE deposit_intents SET state = $2, flags = $3, credit_tx = $4, credited_atoms = $5, credited_shares = $6, updated_at = now(),
               body = jsonb_build_object('intent', body->'intent', 'progress', $7::jsonb, 'creditLedger', $8::bigint) WHERE id = $1`,
            [id, next.deposit.state, [...next.deposit.flags], c?.txHash ?? null, c?.atoms.toString() ?? null, c?.shares.toString() ?? null,
              JSON.stringify(next.deposit.progress), c?.ledger ?? null]);
        }
        return next;
      });
    },

    /** (source_domain, nonce) is unique. Returns the intent that owns the message, which may not be the one asking. */
    async claimMessage(m: BridgeMessage): Promise<string | null> {
      await pool.query(
        `INSERT INTO bridge_messages (source_domain, nonce, intent_id, source_tx, message_hash, amount_atoms, fee_atoms, attestation_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'complete') ON CONFLICT DO NOTHING`,
        [m.sourceDomain, m.nonce, m.intentId, m.sourceTx.slice(2).toLowerCase(), m.messageHash, m.amountAtoms.toString(), m.feeAtoms.toString()]);
      const { rows: found } = await pool.query<{ intent_id: string | null; message_hash: string }>(
        "SELECT intent_id, message_hash FROM bridge_messages WHERE source_domain = $1 AND nonce = $2", [m.sourceDomain, m.nonce]);
      return found[0]?.message_hash === m.messageHash ? found[0].intent_id : null;
    },

    async recordDestination(sourceDomain: number, nonce: string, destinationTx: string): Promise<void> {
      await pool.query("UPDATE bridge_messages SET destination_tx = $3 WHERE source_domain = $1 AND nonce = $2 AND destination_tx IS NULL", [sourceDomain, nonce, destinationTx]);
    },

    /** No member column on purpose: an unmatched transfer is never assigned by guessing. */
    async quarantine(networkRef: string, reason: string, trace: Record<string, unknown>): Promise<void> {
      await pool.query("INSERT INTO quarantine (id, reason, trace, network_ref) VALUES ($1,$2,$3,$4) ON CONFLICT (network_ref) DO NOTHING",
        [randomUUID(), reason, JSON.stringify(trace, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)), networkRef]);
    },
  };
}

export type FundingStore = ReturnType<typeof createFundingStore>;
