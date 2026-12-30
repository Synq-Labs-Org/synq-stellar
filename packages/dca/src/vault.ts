/**
 * DCA ports for a group vault. A slot becomes one ENTER ticket: the kernel evaluates it on fresh chain facts, the
 * ticket is queued in the execution outbox and the execution worker sends it. The ticket nonce is the slot's, so
 * there is one outbox row, and one possible fill, per slot. Chain reads and the worker are injected.
 */
import { Refusal } from "@sync-stellar/domain";
import { evaluate, type ActiveMandate, type DecisionSnapshot, type LeaseChain, type MovePlan, type Now, type VaultState } from "@sync-stellar/kernel";
import { AGENT_KIND, createExecutionStore, enqueue, putSnapshot, type Pool, type SnapshotRow } from "@sync-stellar/ledger";
import type { DcaPorts, ExecutionView, SlotAction } from "./runner.ts";
import { slotNonce, type DcaSchedule, type MandateView } from "./schedule.ts";

export interface VaultFacts {
  readonly mandate: ActiveMandate;
  /** Positions of every pool and venue of the mandate. `outstanding` is filled in here. */
  readonly vault: Omit<VaultState, "outstanding">;
  readonly lease: LeaseChain;
  /** Venues are marked only where the caller's pins match the code on chain. */
  readonly snapshot: DecisionSnapshot;
  /** What the snapshot was made from, stored under its hash. */
  readonly record: SnapshotRow;
  readonly now: Now;
}

export interface VaultPortsDeps {
  readonly pool: Pool;
  readonly agent: string;
  /** Fee and sequence account of the execution worker. */
  readonly source: string;
  /** The chain's active mandate, null when there is none. Throws when it cannot be read. */
  mandate(schedule: DcaSchedule): Promise<ActiveMandate | null>;
  facts(schedule: Pick<DcaSchedule, "groupId" | "vault" | "venue">): Promise<VaultFacts>;
  quote: DcaPorts["quote"];
  /** The execution worker: `createProcessor(...).process`. */
  process(executionId: string): Promise<unknown>;
  /** Venue tokens the confirmed transaction delivered to the vault; null when that cannot be shown. */
  received(txHash: string, schedule: Pick<SlotAction, "vault" | "venue">): Promise<bigint | null>;
}

/** States from which nothing has ever been sent. */
const UNSENT: readonly string[] = ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED", "SIGNED_PERSISTED"];

interface Row { id: string; plan: { nonce: string; vault: string; pool: string } }

export function createVaultPorts(deps: VaultPortsDeps): DcaPorts {
  const store = createExecutionStore(deps.pool);

  /** The one outbox row of a slot, found by its nonce. */
  async function rowFor(actionKey: string): Promise<Row | null> {
    const nonce = slotNonce({ actionKey });
    const { rows } = await deps.pool.query<{ id: string; body: Row["plan"] }>(
      `SELECT e.id, p.body FROM executions e JOIN plans p ON p.id = e.plan_id WHERE e.kind = $1 AND p.body->>'nonce' = $2`, [AGENT_KIND, nonce]);
    if (rows.length > 1) throw new Refusal("ACTION_KEY_CONFLICT", { actionKey });
    return rows[0] ? { id: rows[0].id, plan: rows[0].body } : null;
  }

  async function view(row: Row): Promise<ExecutionView> {
    const record = await store.get(row.id);
    if (record.state === "REJECTED" || record.state === "FAILED") {
      return { state: "FAILED", txHash: record.txHash, reason: record.denialCode ?? record.state };
    }
    if (record.state === "RECONCILED" && record.txHash) {
      const received = await deps.received(record.txHash, { vault: row.plan.vault, venue: row.plan.pool });
      if (received !== null) return { state: "FILLED", txHash: record.txHash, received };
    }
    // Everything else, including UNKNOWN and a postcondition mismatch, may still have happened.
    return { state: "PENDING", txHash: record.txHash, unsent: UNSENT.includes(record.state) };
  }

  async function advance(row: Row): Promise<ExecutionView> {
    await deps.process(row.id);
    return view(row);
  }

  /** Kernel first, then one transaction: the decision and the queued ticket. Returns a refusal reason, or null. */
  async function queue(action: SlotAction): Promise<string | null> {
    const facts = await deps.facts(action);
    const { mandate, now } = facts;
    const deadline = [BigInt(action.deadline), facts.snapshot.expiresAt, mandate.params.expiresAt, mandate.params.agentExpiresAt,
      ...facts.lease.map((l) => l.expiresAt)].reduce((a, b) => (b < a ? b : a));
    const leaf = facts.lease[0];
    if (!leaf) return "NO_LEASE";
    const plan: MovePlan = {
      schemaVersion: 1, action: "ENTER", networkId: mandate.params.networkId, vault: action.vault, mandateHash: action.mandateHash,
      epoch: action.epoch, snapshotHash: facts.snapshot.hash, deadline, agent: deps.agent, leaseId: leaf.id, pool: action.venue,
      asset: mandate.params.asset, amount: action.amount, minEffect: action.minEffect, nonce: action.nonce,
    };
    // Everything queued and unresolved counts against every limit until the chain answers.
    const open = await deps.pool.query<{ body: { nonce: string; leaseId: string; pool: string; amount: string } }>(
      `SELECT p.body FROM executions e JOIN plans p ON p.id = e.plan_id WHERE e.group_id = $1 AND e.kind = $2
         AND e.state NOT IN ('RECONCILED','REJECTED','FAILED','CONFIRMED') LIMIT 64`, [action.groupId, AGENT_KIND]);
    const vault: VaultState = {
      ...facts.vault,
      outstanding: open.rows.map(({ body }) => ({ nonce: body.nonce, leaseId: BigInt(body.leaseId), pool: body.pool, amount: BigInt(body.amount) })),
    };
    const inputs = { mandate, vault, lease: facts.lease, snapshot: facts.snapshot };
    const decision = evaluate(plan, mandate, vault, facts.lease, facts.snapshot, now);
    if (decision.verdict !== "ALLOW") return decision.reasons.join(",");
    await putSnapshot(deps.pool, facts.record);
    await enqueue(deps.pool, { groupId: action.groupId, plan, decision, inputs });
    return null;
  }

  return {
    async mandate(schedule): Promise<MandateView | null> {
      const m = await deps.mandate(schedule);
      if (!m) return null;
      const p = m.params;
      return {
        hash: m.hash, epoch: m.epoch, paused: m.paused, agentRevoked: m.agentRevoked,
        expiresAt: Number(p.agentExpiresAt < p.expiresAt ? p.agentExpiresAt : p.expiresAt),
        maxAction: p.maxAction, pools: p.pools.map((r) => r.pool),
      };
    },
    quote: (schedule, deadline) => deps.quote(schedule, deadline),
    async find(actionKey) {
      const row = await rowFor(actionKey);
      return row ? view(row) : null;
    },
    async drop(actionKey, reason) {
      const row = await rowFor(actionKey);
      if (!row) return { state: "FAILED", txHash: null, reason };
      await store.withLane(deps.source, async () => {
        const record = await store.get(row.id);
        if (!UNSENT.includes(record.state)) return;
        const to = record.state === "SIGNED_PERSISTED" ? "FAILED" : "REJECTED";
        await store.transition(record.id, record.version, to, { denialCode: reason });
      });
      return view(row);
    },
    async submit(action) {
      const queued = await rowFor(action.actionKey);
      // Queued, sent or settled: the worker looks it up. The ticket is never rebuilt.
      if (queued) return advance(queued);
      let refused: string | null;
      try {
        refused = await queue(action);
      } catch (error) {
        // A concurrent caller queued this slot first, with its own snapshot.
        if (!(error instanceof Refusal) || error.code !== "ACTION_KEY_CONFLICT") throw error;
        refused = null;
      }
      const row = await rowFor(action.actionKey);
      if (row) return advance(row);
      if (refused === null) throw new Refusal("ACTION_KEY_CONFLICT", { actionKey: action.actionKey });
      // A used nonce with no row (a lost database) means the slot filled: never report it as not having happened.
      if (refused.includes("NONCE_USED")) return { state: "PENDING", txHash: null };
      return { state: "FAILED", txHash: null, reason: refused };
    },
  };
}
