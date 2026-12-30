/**
 * The outbox is the `executions` table: a PROPOSED row of kind AGENT_EXECUTE, written in one transaction with the
 * kernel decision in `plans`. No key and no network code lives here, so producers may import it.
 */
import { randomUUID } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";
import {
  contentHash, parsePlan, planHash, ticketFor, type ActiveMandate, type Decision, type DecisionSnapshot, type LeaseChain, type MovePlan, type Ticket, type VaultState,
} from "@sync-stellar/kernel";
import { withTransaction, type Pool, type Queryable } from "./db.ts";

export const AGENT_KIND = "AGENT_EXECUTE";

/** One action per network, vault, mandate epoch and ticket nonce; the same nonce cannot be queued twice. */
export const actionKeyFor = (p: MovePlan) => `agent:${p.networkId}:${p.vault}:${p.epoch}:${p.nonce}`;

/** jsonb form: bigint as a decimal string. */
export const toJson = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));

const BIG = ["lease", "amount", "minEffect", "deadline"] as const;

/** Inverse of `toJson` for a ticket. Extra or missing keys survive, so the kernel comparison sees them. */
export function ticketFromJson(json: unknown): Ticket {
  if (typeof json !== "object" || json === null) throw new Refusal("TICKET_MISMATCH", { fields: "ticket" });
  const copy: Record<string, unknown> = { ...(json as Record<string, unknown>) };
  for (const field of BIG) {
    const text = copy[field];
    if (typeof text !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(text)) throw new Refusal("TICKET_MISMATCH", { fields: `ticket.${field}` });
    copy[field] = BigInt(text);
  }
  return copy as unknown as Ticket;
}

/** What the kernel was given, kept so the worker can evaluate it again. */
export interface KernelInputs {
  readonly mandate: ActiveMandate;
  readonly vault: VaultState;
  readonly lease: LeaseChain;
  readonly snapshot: DecisionSnapshot;
}

/** Amounts are tagged, so they come back as bigint and nothing else does. */
const inputsToJson = (inputs: KernelInputs) => JSON.stringify(inputs, (_k, v: unknown) => (typeof v === "bigint" ? { $big: v.toString() } : v));
export const inputsFromJson = (json: unknown): KernelInputs => JSON.parse(JSON.stringify(json), (_k, v: unknown) => {
  const tagged = (v as { $big?: unknown } | null)?.$big;
  return typeof tagged === "string" ? BigInt(tagged) : v;
}) as KernelInputs;

export interface ExecutionStatus {
  readonly executionId: string;
  readonly state: string;
  readonly txHash: string | null;
  readonly denialCode: string | null;
  /** Nothing further will happen to this row on its own. */
  readonly done: boolean;
}

export async function readExecution(db: Queryable, actionKey: string): Promise<ExecutionStatus | null> {
  const { rows } = await db.query<{ id: string; state: string; tx_hash: string | null; denial_code: string | null }>(
    "SELECT id, state, tx_hash, denial_code FROM executions WHERE action_key = $1", [actionKey]);
  const r = rows[0];
  if (!r) return null;
  const done = ["REJECTED", "FAILED", "RECONCILED"].includes(r.state) || (r.state === "CONFIRMED" && r.denial_code !== null);
  return { executionId: r.id, state: r.state, txHash: r.tx_hash, denialCode: r.denial_code, done };
}

/**
 * Records a kernel ALLOW and queues its ticket, atomically. Delivering the same decision again returns the same
 * action; a different ticket under the same action key is refused.
 */
export async function enqueue(pool: Pool, input: { groupId: string; plan: MovePlan; decision: Decision; inputs: KernelInputs }): Promise<{ actionKey: string; executionId: string }> {
  const { groupId, decision } = input;
  if (decision.verdict !== "ALLOW" || !decision.ticket) throw new Refusal("NOT_KERNEL_ALLOWED");
  const plan = parsePlan(JSON.parse(toJson(input.plan))) as MovePlan;
  const ticket = ticketFor(plan);
  if (contentHash(ticket) !== contentHash(decision.ticket)) throw new Refusal("TICKET_MISMATCH", { fields: "ticket" });
  const actionKey = actionKeyFor(plan);
  const planId = planHash(plan);
  const ticketHash = contentHash(ticket);
  return withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO plans (id, group_id, snapshot_id, mandate_hash, decision, reasons, body, inputs) VALUES ($1,$2,$3,$4,'ALLOW','{}',$5,$6)
       ON CONFLICT (id) DO NOTHING`,
      [planId, groupId, plan.snapshotHash, plan.mandateHash, toJson(plan), inputsToJson(input.inputs)]);
    await client.query(
      `INSERT INTO executions (id, action_key, group_id, plan_id, kind, state, ticket_hash, expected) VALUES ($1,$2,$3,$4,$5,'PROPOSED',$6,$7)
       ON CONFLICT (action_key) DO NOTHING`,
      [randomUUID(), actionKey, groupId, planId, AGENT_KIND, ticketHash, toJson({ request: { ticket } })]);
    const { rows } = await client.query<{ id: string; ticket_hash: string; group_id: string }>(
      "SELECT id, ticket_hash, group_id FROM executions WHERE action_key = $1", [actionKey]);
    const row = rows[0]!;
    if (row.ticket_hash !== ticketHash || row.group_id !== groupId) throw new Refusal("ACTION_KEY_CONFLICT", { actionKey });
    return { actionKey, executionId: row.id };
  });
}
