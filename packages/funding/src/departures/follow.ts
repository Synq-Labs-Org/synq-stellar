/**
 * What became of a departure. It only looks: at the execution record and the ledger, at Circle, and at the other chain.
 * It never sends and never signs, so it can run anywhere and any number of times.
 */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Queryable } from "@sync-stellar/ledger";
import { departureMessage, STELLAR, type AttestationSource, type DepartureTerms, type Hex, type MintReader } from "@sync-stellar/plugin-cctp";

export type DepartureState = "APPROVE" | "APPROVING" | "BURN" | "BURNING" | "BURNED" | "ATTESTED" | "ARRIVED";

export interface DepartureRow {
  id: string; user_id: string; network_id: string; request_hash: string; account: string; domain: number; recipient: Hex;
  amount_atoms: string; max_fee_atoms: string; state: DepartureState; pending_operation: string | null; pending_approval: unknown;
  sent_operation: string | null; expiry_ledger: string | null; burn_tx: string | null; message: Hex | null; attestation: Hex | null;
  nonce: string | null; fee_atoms: string | null; forward_tx: string | null; forward_state: string | null; reason: string | null;
  created_at: Date; updated_at: Date;
}

export const departureTerms = (r: DepartureRow): DepartureTerms => ({
  account: r.account, domain: r.domain, recipient: r.recipient, amountAtoms: BigInt(r.amount_atoms), maxFeeAtoms: BigInt(r.max_fee_atoms),
});

export interface DepartureFollowerDeps {
  readonly pool: Queryable;
  readonly client: ChainClient;
  /** Looks an execution up by its hash and records what the ledger says. Never submits. */
  readonly reconcile: (executionId: string) => Promise<unknown>;
  readonly attestations: AttestationSource;
  readonly mints: MintReader;
}

const SETTLED = new Set(["CONFIRMED", "RECONCILED"]);
const DEAD = new Set(["FAILED", "REJECTED"]);
/** Rows that were never given a signed transaction: once the signature has run out they never will move anything. */
const UNSENT = new Set(["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"]);

export function createDepartureFollower(deps: DepartureFollowerDeps) {
  const { pool, client } = deps;
  const networkId = client.network.networkId;

  async function load(id: string): Promise<DepartureRow> {
    const { rows } = await pool.query<DepartureRow>("SELECT * FROM departures WHERE id = $1 AND network_id = $2", [id, networkId]);
    if (!rows[0]) throw new Refusal("RESOURCE_NOT_FOUND");
    return rows[0];
  }

  /** Changes a row only if it has not moved on meanwhile. */
  async function move(row: DepartureRow, changes: Partial<DepartureRow>): Promise<DepartureRow> {
    const names = Object.keys(changes) as (keyof DepartureRow)[];
    const { rows } = await pool.query<DepartureRow>(
      `UPDATE departures SET ${names.map((n, i) => `${n} = $${i + 4}`).join(", ")}, updated_at = now()
        WHERE id = $1 AND state = $2 AND sent_operation IS NOT DISTINCT FROM $3 RETURNING *`,
      [row.id, row.state, row.sent_operation, ...names.map((n) => changes[n])]);
    return rows[0] ?? load(row.id);
  }

  const execution = async (row: DepartureRow) => {
    const key = `sponsor:${row.user_id}:${row.sent_operation}`;
    const { rows } = await pool.query<{ id: string; state: string; tx_hash: string | null; denial_code: string | null }>(
      "SELECT id, state, tx_hash, denial_code FROM executions WHERE action_key IN ($1, $1 || ':exit') ORDER BY updated_at DESC", [key]);
    return rows.find((r) => SETTLED.has(r.state)) ?? rows[0] ?? null;
  };

  /** APPROVING or BURNING: moves on only on what the ledger shows, and back only when nothing can have moved. */
  async function sent(row: DepartureRow): Promise<DepartureRow> {
    const back: DepartureState = row.state === "APPROVING" ? "APPROVE" : "BURN";
    let found = await execution(row);
    if (found && !SETTLED.has(found.state) && !DEAD.has(found.state) && !UNSENT.has(found.state)) {
      await deps.reconcile(found.id);
      found = await execution(row);
    }
    if (found && SETTLED.has(found.state)) {
      if (row.state === "APPROVING") return move(row, { state: "BURN", sent_operation: null, expiry_ledger: null, reason: null });
      return move(row, { state: "BURNED", burn_tx: found.tx_hash, reason: null });
    }
    if (found && DEAD.has(found.state)) return move(row, { state: back, sent_operation: null, expiry_ledger: null, reason: found.denial_code ?? "NOT_APPLIED" });
    if (!found || UNSENT.has(found.state)) {
      const latest = await (await client.rpc()).getLatestLedger();
      if (latest.sequence > Number(row.expiry_ledger)) return move(row, { state: back, sent_operation: null, expiry_ledger: null, reason: "NOT_SENT" });
    }
    return row;
  }

  /** BURNED: Circle's message is taken only if it says exactly what was signed. */
  async function attest(row: DepartureRow): Promise<DepartureRow> {
    const answer = await deps.attestations.poll(STELLAR.domain, `0x${row.burn_tx}`);
    if (answer.status !== "complete") return row;
    for (const found of answer.messages) {
      try {
        const m = departureMessage(found.message, departureTerms(row));
        return await move(row, {
          state: "ATTESTED", message: found.message, attestation: found.attestation, nonce: m.nonce, fee_atoms: String(m.body.feeExecuted * 10n),
          forward_tx: found.forwardTxHash ?? null, forward_state: found.forwardState ?? null, reason: null,
        });
      } catch (error) {
        if (!(error instanceof Refusal && error.code === "CCTP_MESSAGE_MISMATCH")) throw error;
      }
    }
    return move(row, { reason: "CCTP_MESSAGE_MISMATCH" });
  }

  /** ATTESTED: arrived only when the other chain shows the message used, whoever sent it there. */
  async function arrive(row: DepartureRow): Promise<DepartureRow> {
    let current = row;
    if (!row.forward_tx) {
      // Only a lead for the person: what counts is the chain below.
      const answer = await deps.attestations.poll(STELLAR.domain, `0x${row.burn_tx}`).catch(() => null);
      const found = answer?.status === "complete" ? answer.messages.find((m) => m.forwardTxHash || m.forwardState) : undefined;
      if (found) current = await move(row, { forward_tx: found.forwardTxHash ?? null, forward_state: found.forwardState ?? null });
    }
    if (current.state !== "ATTESTED" || !(await deps.mints.minted(current.domain, current.nonce!))) return current;
    return move(current, { state: "ARRIVED" });
  }

  async function refresh(id: string): Promise<DepartureRow> {
    const row = await load(id);
    if (row.state === "APPROVING" || row.state === "BURNING") {
      const next = await sent(row);
      return next.state === "BURNED" ? attest(next).catch(() => next) : next;
    }
    if (row.state === "BURNED") return attest(row);
    if (row.state === "ATTESTED") return arrive(row);
    return row;
  }

  /** One pass over everything under way, the longest unlooked-at first. */
  async function tick(): Promise<string[]> {
    const problems: string[] = [];
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM departures WHERE network_id = $1 AND state IN ('APPROVING','BURNING','BURNED','ATTESTED') ORDER BY updated_at LIMIT 50", [networkId]);
    for (const { id } of rows) {
      try {
        const row = await refresh(id);
        if (row.state !== "ARRIVED") await pool.query("UPDATE departures SET updated_at = now() WHERE id = $1", [id]);
      } catch {
        problems.push(`departure ${id}: UNAVAILABLE`);
        await pool.query("UPDATE departures SET updated_at = now() WHERE id = $1", [id]);
      }
    }
    return problems;
  }

  return { load, move, refresh, tick };
}
export type DepartureFollower = ReturnType<typeof createDepartureFollower>;
