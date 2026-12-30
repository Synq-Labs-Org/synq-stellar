/**
 * Drains the outbox. Every row is rechecked against the kernel decision and the chain before the pipeline may sign;
 * an in-flight row is only looked up, and is closed as failed only with proof of no effect.
 */
import { Keypair, rpc, scValToNative, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { createPipeline, type ChainClient, type Checkpoint, type ExecutionRecord, type ExecutionStore, type PipelineDeps } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { addsRisk, contentHash, evaluate, invocationFor, parsePlan, planHash, verifyTicket, type Decision, type MovePlan, type Ticket } from "@sync-stellar/kernel";
import { createExecutionStore, getSnapshot, GROUP_WASM_PINS, verifiedContracts, type Pool, type WasmPins } from "@sync-stellar/ledger";
import { assertPolicy, isNonceUsed } from "./chain.ts";
import type { Deployment } from "./deployment.ts";
import { guardedSigners, type Admitted } from "./guard.ts";
import { agentReservation, type AgentLimits } from "./limits.ts";
import { assertNotStopped } from "./recurring-hold.ts";
import { actionKeyFor, AGENT_KIND, inputsFromJson, ticketFromJson } from "./outbox.ts";
import { decodeTicketArgs, ticketScVal } from "./ticket-call.ts";

export interface ProcessorConfig {
  readonly pool: Pool;
  readonly client: ChainClient;
  /** One fixed vault (tests and single-vault runs), or each group's own recorded contracts. */
  readonly deployment?: Deployment;
  readonly pins?: WasmPins;
  readonly agent: Keypair;
  /** Fee and sequence account; may be the agent itself. */
  readonly source: Keypair;
  readonly maxFeeStroops: bigint;
  readonly maxTtlSeconds?: number;
  readonly limits?: AgentLimits;
  readonly poll?: PipelineDeps["poll"];
  /** Fault injection: a throw here behaves like the process dying at that point. */
  readonly checkpoint?: (point: Checkpoint) => void;
  /** Receives codes and ids only, never values that could hold a secret. */
  readonly log?: (line: string) => void;
}

const units = (atoms: bigint): string => {
  if (atoms < 0n) return `-${units(-atoms)}`;
  const part = (atoms % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${atoms / 10_000_000n}${part ? `.${part}` : ""}`;
};
const PRE_SEND = ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED", "SIGNED_PERSISTED"];
const IN_FLIGHT = ["SUBMITTED", "UNKNOWN"];
/** Refusals that describe the reader, not the ticket: the row stays queued and the ticket's deadline bounds the wait. */
const TRANSIENT = ["READ_FAILED", "CONTRACT_NOT_FOUND", "RESTORE_REQUIRED", "RPC_LAGGING", "SEQUENCE_LANE_BUSY", "STALE_EXECUTION", "ILLEGAL_TRANSITION"];

/** The ledger store, plus: the producer queued only the request, so the first `open` completes `expected`. */
function outboxStore(pool: Pool): ExecutionStore {
  const inner = createExecutionStore(pool);
  return {
    ...inner,
    async open(input) {
      await pool.query(
        "UPDATE executions SET expected = expected || $2::jsonb WHERE action_key = $1 AND kind = $3 AND state = 'PROPOSED' AND NOT expected ? 'source'",
        [input.actionKey, JSON.stringify(input.expected), AGENT_KIND]);
      return inner.open(input);
    },
  };
}

export function createProcessor(config: ProcessorConfig) {
  const { pool, client } = config;
  const store = outboxStore(pool);
  const passphrase = client.network.passphrase;
  const sourceAddress = config.source.publicKey();
  const log = config.log ?? (() => {});

  /** Group contracts are used only while the chain shows the pinned code. */
  async function deploymentFor(executionId: string): Promise<Deployment> {
    if (config.deployment) return config.deployment;
    const { rows } = await pool.query<{ group_id: string }>("SELECT group_id FROM executions WHERE id = $1", [executionId]);
    return verifiedContracts(pool, client, config.pins ?? GROUP_WASM_PINS, rows[0]!.group_id);
  }

  async function latest() {
    const ledger = await (await client.rpc()).getLatestLedger();
    return { sequence: ledger.sequence, time: BigInt(ledger.closeTime) };
  }

  /** The kernel again, on what it was given and at the chain's current time: it must still allow exactly this ticket. */
  async function reevaluate(planId: string, inputs: unknown, plan: MovePlan, ticket: Ticket): Promise<void> {
    if (!inputs) throw new Refusal("KERNEL_MISMATCH", { plan: planId, reasons: "NO_INPUTS" });
    const now = await latest();
    let decision: Decision;
    try {
      const { mandate, vault, lease, snapshot } = inputsFromJson(inputs);
      decision = evaluate(plan, mandate, vault, lease, snapshot, { time: now.time, ledger: now.sequence });
    } catch {
      throw new Refusal("KERNEL_MISMATCH", { plan: planId, reasons: "INPUTS_UNREADABLE" });
    }
    if (decision.verdict !== "ALLOW") throw new Refusal("KERNEL_MISMATCH", { plan: planId, reasons: decision.reasons.join(",") });
    if (!decision.ticket || contentHash(decision.ticket) !== contentHash(ticket)) throw new Refusal("KERNEL_MISMATCH", { plan: planId, reasons: "TICKET" });
  }

  /** The kernel's recorded ALLOW and the queued ticket must be one and the same. */
  async function kernelDecision(record: ExecutionRecord): Promise<Admitted & { groupId: string; inputs: unknown }> {
    const { rows } = await pool.query<{ plan_id: string; group_id: string; decision: string; snapshot_id: string; mandate_hash: string; body: unknown; inputs: unknown }>(
      `SELECT e.plan_id, e.group_id, p.decision, p.snapshot_id, p.mandate_hash, p.body, p.inputs FROM executions e
         JOIN plans p ON p.id = e.plan_id AND p.group_id = e.group_id WHERE e.id = $1`, [record.id]);
    const row = rows[0];
    if (!row || row.decision !== "ALLOW") throw new Refusal("NOT_KERNEL_ALLOWED");
    const plan = parsePlan(row.body);
    if (plan.action === "HOLD" || planHash(plan) !== row.plan_id || plan.snapshotHash !== row.snapshot_id || plan.mandateHash !== row.mandate_hash) {
      throw new Refusal("PLAN_TAMPERED");
    }
    const ticket = ticketFromJson((record.expected.request as { ticket?: unknown } | undefined)?.ticket);
    verifyTicket(ticket, plan, invocationFor(ticket, plan));
    if (record.actionKey !== actionKeyFor(plan)) throw new Refusal("ACTION_KEY_CONFLICT", { actionKey: record.actionKey });
    return { ticket, plan, groupId: row.group_id, inputs: row.inputs };
  }

  async function admit(record: ExecutionRecord) {
    const admitted = await kernelDecision(record);
    const { plan, groupId } = admitted;
    const deployment = await deploymentFor(record.id);
    if (plan.networkId !== client.network.networkId) throw new Refusal("NETWORK_MISMATCH");
    if (plan.vault !== deployment.vault) throw new Refusal("VAULT_MISMATCH");
    if (plan.agent !== config.agent.publicKey()) throw new Refusal("AGENT_MISMATCH");
    const now = await latest();
    // A node behind the ledger the plan was read at cannot judge it: its older state must not reject the row for good.
    const readAt = (admitted.inputs as { snapshot?: { ledgerTo?: unknown } } | null)?.snapshot?.ledgerTo;
    if (typeof readAt === "number" && now.sequence < readAt) throw new Refusal("RPC_LAGGING");
    if (now.time >= plan.deadline) throw new Refusal("TICKET_EXPIRED");
    if (!(await getSnapshot(pool, plan.snapshotHash))) throw new Refusal("SNAPSHOT_UNKNOWN");
    // Chapter 28: a postcondition mismatch quarantines the group's new risk until someone reviews it.
    if (addsRisk(plan.action)) {
      // Until an operator has looked at that very move (apps/api/src/agent-hold).
      const held = await pool.query(
        `SELECT 1 FROM executions e WHERE group_id = $1 AND kind = $2 AND denial_code = 'POSTCONDITION_MISMATCH'
           AND NOT EXISTS (SELECT 1 FROM agent_hold_reviews r WHERE r.execution_id = e.id) LIMIT 1`, [groupId, AGENT_KIND]);
      if (held.rowCount) throw new Refusal("GROUP_QUARANTINED");
    }
    await assertPolicy(client, deployment, plan, now.time);
    await assertNotStopped(pool, plan);
    if (await isNonceUsed(client, deployment.authority, plan.agent, plan.nonce)) throw new Refusal("NONCE_USED");
    // Last, so the named refusals above stay what they were.
    await reevaluate(planHash(plan), admitted.inputs, plan, admitted.ticket);
    return { ...admitted, deployment, ttl: Number(plan.deadline - now.time) };
  }

  /** The ticket inside the persisted bytes: what was really signed, whatever the row says now. */
  function signedTicket(record: ExecutionRecord): { agent: string; nonce: string; minEffect: bigint } {
    const tx = TransactionBuilder.fromXdr(record.signedXdr!, passphrase) as Transaction;
    const op = tx.operations[0];
    if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Refusal("STORED_TRANSACTION_CORRUPT");
    const fields = new Map(decodeTicketArgs(op.func.invokeContract.args[0]!).map((a) => [a.name, a.value]));
    return { agent: fields.get("agent") as string, nonce: fields.get("nonce") as string, minEffect: fields.get("min_effect") as bigint };
  }

  async function verifyEffect(record: ExecutionRecord) {
    const ticket = signedTicket(record);
    const value = record.effect?.returnValue;
    const measured = typeof value === "string" ? (scValToNative(xdr.ScVal.fromXdr(value, "base64")) as unknown) : null;
    // A node behind the ledger that included the transaction would report the nonce as unused.
    const ledger = Number(record.effect?.ledger ?? 0);
    const consumed = await isNonceUsed(client, (await deploymentFor(record.id)).authority, ticket.agent, ticket.nonce, ledger);
    return {
      ok: typeof measured === "bigint" && measured >= ticket.minEffect && consumed,
      effect: { vaultEffect: typeof measured === "bigint" ? measured.toString() : null, nonceConsumed: consumed },
    };
  }

  function pipelineFor(admitted: (Admitted & { deployment: Deployment }) | null, groupId?: string) {
    // Lookups never sign: without an admitted ticket there is no signer at all.
    const signers = admitted && guardedSigners({
      agent: config.agent, source: config.source, networkId: client.network.networkId, passphrase, vault: admitted.deployment.vault, admitted,
    });
    const refuse = async (): Promise<never> => { throw new Refusal("SIGN_REFUSED", { field: "admission" }); };
    return createPipeline({
      client, store, verifyEffect,
      ...(groupId ? { reservation: agentReservation(groupId, config.limits) } : {}),
      envelopeSigner: signers?.envelope ?? { publicKey: sourceAddress, signEnvelope: refuse },
      authSigners: signers ? [signers.auth] : [],
      ...(config.poll ? { poll: config.poll } : {}),
      ...(config.checkpoint ? { checkpoint: config.checkpoint } : {}),
    });
  }

  /** Closes a row that was never sent, unless another processor moved it meanwhile. */
  async function refuseRow(seen: ExecutionRecord, error: Refusal): Promise<ExecutionRecord> {
    return store.withLane(sourceAddress, async () => {
      const now = await store.get(seen.id);
      if (now.version !== seen.version) return now;
      log(`execution ${now.id} refused ${error.code}`);
      return store.transition(now.id, now.version, now.state === "SIGNED_PERSISTED" ? "FAILED" : "REJECTED", { denialCode: error.code, effect: error.detail });
    });
  }

  /**
   * By hash first. If that cannot decide and the envelope's time bound has passed, the on-chain nonce does:
   * unused means these bytes had no effect and never can; used means the ticket executed.
   */
  async function resolveInFlight(record: ExecutionRecord): Promise<ExecutionRecord> {
    // Before the lookup may close it as not included: a used nonce means it was, whatever the answering node says.
    const settled = await store.withLane(record.expected.source as string, async () => {
      const current = await store.get(record.id);
      if (!IN_FLIGHT.includes(current.state)) return null;
      const now = await latest();
      if (!(now.time > BigInt(current.validUntil!))) return null;
      const ticket = signedTicket(current);
      if (!(await isNonceUsed(client, (await deploymentFor(current.id)).authority, ticket.agent, ticket.nonce, now.sequence))) return null;
      const receipt = await (await client.rpc()).getTransaction(current.txHash!);
      return receipt.status === rpc.Api.GetTransactionStatus.NOT_FOUND
        ? store.transition(current.id, current.version, "CONFIRMED", { denialCode: "CONFIRMED_BY_NONCE" }) : null;
    });
    if (settled) return settled;
    const found = await pipelineFor(null).reconcileById(record.id);
    if (!IN_FLIGHT.includes(found.state)) return found;
    return store.withLane(found.expected.source as string, async () => {
      const current = await store.get(found.id);
      if (!IN_FLIGHT.includes(current.state)) return current;
      const now = await latest();
      if (now.time <= BigInt(current.validUntil!)) return current;
      const ticket = signedTicket(current);
      const deployment = await deploymentFor(current.id);
      return (await isNonceUsed(client, deployment.authority, ticket.agent, ticket.nonce, now.sequence))
        ? store.transition(current.id, current.version, "CONFIRMED", { denialCode: "CONFIRMED_BY_NONCE" })
        : store.transition(current.id, current.version, "FAILED", { denialCode: "EXPIRED_NONCE_UNUSED" });
    });
  }

  async function process(id: string): Promise<ExecutionRecord> {
    const record = await store.get(id);
    if (record.kind !== AGENT_KIND) throw new Refusal("NOT_AN_AGENT_EXECUTION", { executionId: id });
    if (IN_FLIGHT.includes(record.state)) return resolveInFlight(record);
    if (record.state === "CONFIRMED") return record.denialCode === null || record.denialCode === "CONFIRMED_BY_NONCE" ? pipelineFor(null).reconcileById(id) : record;
    if (!PRE_SEND.includes(record.state)) return record;
    // A node on another network is a fault of the node, not of the row: outside the block that would reject it.
    await client.rpc();
    try {
      const { ticket, plan, groupId, deployment, ttl } = await admit(record);
      const call = { contract: deployment.vault, fn: "execute", args: [ticketScVal(ticket)] };
      return await pipelineFor({ ticket, plan, deployment }, groupId).run({
        actionKey: record.actionKey, kind: AGENT_KIND, groupId, planId: planHash(plan), source: sourceAddress, call,
        auth: [{ address: plan.agent, invocation: call }], maxFeeStroops: config.maxFeeStroops,
        ttlSeconds: Math.min(config.maxTtlSeconds ?? 120, ttl),
      });
    } catch (error) {
      if (!(error instanceof Refusal) || TRANSIENT.includes(error.code)) throw error;
      return refuseRow(record, error);
    }
  }

  /**
   * Past the time an RPC keeps a receipt, an action confirmed only by its nonce can no longer be checked here. It is given
   * its own code, so that it is not mistaken for one still waiting; it is not reconciled and its effect stays unknown.
   */
  async function giveUpOnReceipts(limit: number): Promise<void> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM executions WHERE kind = $1 AND state = 'CONFIRMED' AND denial_code = 'CONFIRMED_BY_NONCE'
         AND updated_at <= now() - interval '7 days' ORDER BY updated_at LIMIT $2`, [AGENT_KIND, limit]);
    for (const { id } of rows) {
      try {
        const row = await store.get(id);
        if (row.state !== "CONFIRMED" || row.denialCode !== "CONFIRMED_BY_NONCE") continue;
        await store.transition(id, row.version, "CONFIRMED", { denialCode: "RECEIPT_NEVER_CHECKED" });
        log(`execution ${id} effect never checked RECEIPT_NEVER_CHECKED`);
      } catch (error) {
        log(`execution ${id} deferred ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`);
      }
    }
  }

  /** Tells a group once about each move that did not turn out as expected. Never stops the worker. The older groups hold USDC. */
  const tellHeld = (): Promise<void> => writeHeld().catch(() => log("a group is not yet told that its agent is held"));

  async function writeHeld(): Promise<void> {
    const { rows } = await pool.query<{ id: string; group_id: string; min: string | null; observed: { vaultEffect?: string | null; nonceConsumed?: boolean } | null }>(
      `SELECT e.id, e.group_id, e.expected->'request'->'ticket'->>'minEffect' AS min, e.effect->'observed' AS observed FROM executions e
        WHERE e.kind = $1 AND e.denial_code = 'POSTCONDITION_MISMATCH'
          AND NOT EXISTS (SELECT 1 FROM chat_events c WHERE c.group_id = e.group_id AND c.actor = 'system' AND c.client_key = 'agent-held:' || e.id)`,
      [AGENT_KIND]);
    for (const row of rows) {
      const expected = row.min === null ? "an amount that was not recorded" : `at least ${units(BigInt(row.min))} USDC`;
      const seen = !row.observed ? "the network recorded the move as failed"
        : `${row.observed.vaultEffect == null ? "no amount could be read back" : `${units(BigInt(row.observed.vaultEffect))} USDC`}`
          + (row.observed.nonceConsumed === false ? ", and the permission for the move was not marked as used" : "");
      const text = `A move of the lending agent did not turn out as expected. Expected: ${expected}. Seen: ${seen}. `
        + "The agent will lend nothing more for this group. Everyone can still leave with their share.";
      await pool.query("SELECT append_system_event($1, 'RISK_ALERT', $2::jsonb, $3)", [row.group_id, JSON.stringify({ text, expected, seen }), `agent-held:${row.id}`]);
    }
  }

  /**
   * An action confirmed only by its nonce waits for its receipt as long as an RPC keeps one (seven days), after the rest
   * and in turn: the one looked at longest ago goes first. The time of the last look is kept beside the effect, without
   * touching `updated_at`, which the seven days are measured on.
   * One pass over the outbox, oldest sequence users first. One row's failure does not stop the others.
   */
  async function tick(limit = 50): Promise<number> {
    await giveUpOnReceipts(limit);
    const { rows } = await pool.query<{ id: string; unchecked: boolean }>(
      `SELECT id, COALESCE(denial_code = 'CONFIRMED_BY_NONCE', false) AS unchecked FROM executions WHERE kind = $1 AND (state IN ('PROPOSED','VALIDATED','RESERVED','SIMULATED','SIGNED_PERSISTED','SUBMITTED','UNKNOWN')
         OR (state = 'CONFIRMED' AND (denial_code IS NULL OR (denial_code = 'CONFIRMED_BY_NONCE' AND updated_at > now() - interval '7 days'))))
       ORDER BY CASE WHEN state IN ('SUBMITTED','UNKNOWN') THEN 0 WHEN state = 'SIGNED_PERSISTED' THEN 1
         WHEN denial_code = 'CONFIRMED_BY_NONCE' THEN 3 ELSE 2 END,
         CASE WHEN denial_code = 'CONFIRMED_BY_NONCE' THEN (effect->>'receiptLookedAt')::numeric END NULLS FIRST, updated_at LIMIT $2`,
      [AGENT_KIND, limit]);
    for (const { id, unchecked } of rows) {
      try {
        // Before the look, so that one that fails or hangs also goes to the back.
        if (unchecked) {
          await pool.query(
            `UPDATE executions SET effect = jsonb_set(COALESCE(effect, '{}'::jsonb), '{receiptLookedAt}', to_jsonb(extract(epoch FROM clock_timestamp())))
               WHERE id = $1 AND denial_code = 'CONFIRMED_BY_NONCE'`, [id]);
        }
        await process(id);
      } catch (error) {
        log(`execution ${id} deferred ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`);
      }
    }
    await tellHeld();
    return rows.length;
  }

  return { process, tick };
}

export type Processor = ReturnType<typeof createProcessor>;
