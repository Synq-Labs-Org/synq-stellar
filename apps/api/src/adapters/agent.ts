/**
 * One run of the bounded supervisor (packages/supervisor): children, planner, then the kernel. It holds no key and names
 * no recipient or function: an allowed plan is queued as a ticket for the execution worker, which rechecks it. The
 * stored record is the supervisor's trace; it is served to members only.
 */
import { randomUUID } from "node:crypto";
import type { PlannerModel } from "@sync-stellar/agent-runtime";
import type { ChainClient, DataClass } from "@sync-stellar/chain-stellar";
import { formatAtoms, Refusal } from "@sync-stellar/domain";
import { DENY_REASONS, evaluate, type MovePlan } from "@sync-stellar/kernel";
import { enqueue, putSnapshot, withAdvisoryLock, type Pool, type WasmPins } from "@sync-stellar/ledger";
import type { AgentRun } from "@sync-stellar/schemas";
import { adapterSet, createSupervisorService, REQUIRED_SOURCES, type Adapter, type Expected, type Trace } from "@sync-stellar/supervisor";
import { createLineageStore, createVaultLocks, putTrace } from "@sync-stellar/supervisor/postgres";
import { readGroupFacts, type GroupFacts } from "../facts.ts";
import type { MarketReader } from "../market.ts";
import type { AgentPort } from "../ports.ts";

export interface AgentAdapterDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly pins: WasmPins;
  readonly market: MarketReader;
  /** The rules planner when absent. */
  readonly model?: PlannerModel;
}

interface Row {
  id: string; group_id: string; record: Trace; verdict: AgentRun["verdict"]; reasons: string[]; execution_id: string | null; created_at: Date; data_class: DataClass | null;
}

const PLAN_TTL_SECS = "300";

/** How each action reads before and after its amount. Borrowing and repaying are in the debt asset, everything else in USDC. */
const WORDS = {
  SUPPLY: ["Lend", "USDC to Blend lending pool"], WITHDRAW: ["Withdraw", "USDC from Blend lending pool"],
  SUPPLY_COLLATERAL: ["Post", "USDC as collateral to Blend lending pool"], WITHDRAW_COLLATERAL: ["Take back", "USDC of collateral from Blend lending pool"],
  BORROW: ["Borrow", "of the debt asset from Blend lending pool"], REPAY: ["Repay", "of the debt asset to Blend lending pool"],
  ENTER: ["Put", "USDC into venue"], EXIT: ["Take", "USDC out of venue"],
} as const;

/** Written from codes and amounts only: the trace carries no planner text. The planner is named beside it, not in it. */
export function summaryOf({ outcome }: Pick<Trace, "outcome">): string {
  if (!outcome.move) return `${outcome.kind}${outcome.reasons.length ? `: ${outcome.reasons.join(", ")}` : ""}.`;
  const [verb, rest] = WORDS[outcome.move.action as keyof typeof WORDS];
  const { pool, amount } = outcome.move;
  // Every testnet asset here has 7 decimals.
  return `${verb} ${formatAtoms(BigInt(amount), 7)} ${rest} ${pool.slice(0, 6)}…${pool.slice(-6)}.`;
}

/** Weakest first: a run is only as good as the weakest thing it read. */
const CLASSES: readonly DataClass[] = ["LOCAL_UNIT", "LOCAL_UPSTREAM", "TESTNET_READ"];

const toRun = (r: Row): AgentRun => ({
  evidence: r.data_class,
  runId: r.id, groupId: r.group_id, createdAt: r.created_at.toISOString(), planner: r.record.planner?.label ?? "none", verdict: r.verdict,
  reasons: r.reasons, summary: summaryOf(r.record), executionId: r.execution_id, record: r.record,
});

/** What was just read, registered one source at a time. Anything not read from testnet is labelled a fixture. */
function sourcesOf({ facts }: GroupFacts, live: boolean) {
  const origin = live ? "LIVE" as const : "FIXTURE" as const;
  const expected: Expected[] = [
    ...REQUIRED_SOURCES,
    ...facts.market.rates.map(({ pool }) => ({ id: `rate-${pool}`, capability: "read:market" as const, required: false, pool })),
  ];
  const adapter = (id: string, sourceClass: Adapter["sourceClass"], data: unknown): Adapter => ({
    id, sourceClass, origin, costUnits: 1,
    health: async () => ({ pluginId: id, status: "ENABLED", reasons: [], ledger: null }),
    read: async () => data,
  });
  const adapters = [
    adapter("mandate", "CHAIN", facts.mandate), adapter("vault", "CHAIN", facts.vault), adapter("lease", "CHAIN", facts.lease),
    adapter("market-snapshot", "PROVIDER", facts.market.snapshot),
    ...facts.market.rates.map(({ pool, quote }) => adapter(`rate-${pool}`, "PROVIDER", quote)),
  ];
  return () => adapterSet(expected, adapters, live ? "LIVE" : "TEST_FIXTURE");
}

export function agentPort(deps: AgentAdapterDeps): AgentPort {
  const { pool } = deps;
  const locks = createVaultLocks(pool);
  const lineage = createLineageStore(pool);
  const columns = "r.id, r.group_id, r.record, r.verdict, r.reasons, r.execution_id, r.created_at, r.data_class";

  /** Frees the vault of plans whose execution reached a final answer. */
  async function settleClaims(groupId: string): Promise<void> {
    const { rows } = await pool.query<{ task_id: string; ledger: string | null }>(
      `SELECT c.task_id, e.effect->>'ledger' AS ledger FROM supervisor_claims c
         JOIN agent_runs r ON r.id::text = c.task_id JOIN executions e ON e.id = r.execution_id
        WHERE r.group_id = $1 AND c.state = 'EXECUTING' AND e.state IN ('RECONCILED','REJECTED','FAILED')`, [groupId]);
    for (const row of rows) await locks.settle(row.task_id, Number(row.ledger ?? 0));
  }

  async function member(userId: string, groupId: string): Promise<void> {
    const found = await pool.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE'", [groupId, userId]);
    if (!found.rowCount) throw new Refusal("GROUP_NOT_FOUND");
  }

  async function run(userId: string, groupId: string): Promise<AgentRun> {
    const open = await pool.query(
      "SELECT 1 FROM executions WHERE group_id = $1 AND kind = 'AGENT_EXECUTE' AND state NOT IN ('CONFIRMED','RECONCILED','REJECTED','FAILED') LIMIT 1", [groupId]);
    // One agent action at a time: its effect is not in the vault state yet.
    if (open.rowCount) throw new Refusal("AGENT_BUSY", { field: "EXECUTION_IN_PROGRESS" });
    await settleClaims(groupId);
    const read: GroupFacts = await readGroupFacts(deps, groupId);
    const runId = randomUUID();
    const supervisor = createSupervisorService({
      adapters: sourcesOf(read, deps.market.evidence === "TESTNET_READ"), locks, lineage, ...(deps.model ? { model: deps.model } : {}),
    });
    const { plan, trace } = await supervisor.run({
      taskId: runId, trigger: "MEMBER_REQUEST", networkId: read.facts.vault.networkId, vault: read.facts.vault.vault,
      holdingSecs: "2592000", planTtlSecs: PLAN_TTL_SECS, now: { time: read.now.time.toString(), ledger: read.now.ledger },
    });
    await putTrace(pool, read.facts.vault, trace);
    // The kernel again, on the facts as they are stored beside the queued ticket.
    const decision = plan ? evaluate(plan, read.facts.mandate, read.facts.vault, read.facts.lease, read.decision, read.now) : null;
    let verdict: AgentRun["verdict"] = trace.outcome.kind === "HOLD" ? "HOLD" : "REFUSED";
    let reasons: string[] = [...trace.outcome.reasons];
    if (decision) {
      verdict = decision.verdict === "DENY" ? "DENY" : "ALLOW";
      reasons = decision.verdict === "DENY" ? [...decision.reasons] : [];
    } else if (trace.outcome.kind === "REFUSED" && reasons.length && reasons.every((r) => (DENY_REASONS as readonly string[]).includes(r))) {
      verdict = "DENY";
    }
    await pool.query("INSERT INTO agent_runs (id, group_id, requested_by, record, verdict, reasons, data_class) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [runId, groupId, userId, JSON.stringify(trace), verdict, reasons,
        CLASSES[Math.min(CLASSES.indexOf(deps.client.evidence), CLASSES.indexOf(deps.market.evidence))]]);

    let executionId: string | null = null;
    if (verdict === "ALLOW") {
      const { market } = read;
      await putSnapshot(pool, {
        id: market.hash, schemaVersion: market.schemaVersion, ledgerFrom: market.ledgerFrom, ledgerTo: market.ledgerTo,
        quality: market.qualityFlags.join(",") || "OK",
        body: JSON.parse(JSON.stringify(market, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))),
      });
      const { mandate, vault, lease } = read.facts;
      executionId = (await enqueue(pool, {
        groupId, plan: plan as MovePlan, decision: decision!, inputs: { mandate, vault, lease, snapshot: read.decision },
      })).executionId;
      await pool.query("UPDATE agent_runs SET execution_id = $2 WHERE id = $1", [runId, executionId]);
      await locks.begin(runId);
    } else if (plan) {
      await locks.abandon(runId);
    }
    // No chat text here: the event is what every reader of the group stream sees.
    await pool.query("SELECT append_system_event($1, $2, $3::jsonb, $4)",
      [groupId, verdict === "DENY" || verdict === "REFUSED" ? "PLAN_DENIED" : "PLAN_PROPOSED", JSON.stringify({ runId, verdict, reasons }), `run:${runId}`]);
    const { rows } = await pool.query<Row>(`SELECT ${columns} FROM agent_runs r WHERE r.id = $1`, [runId]);
    return toRun(rows[0]!);
  }

  return {
    async run(userId, groupId) {
      await member(userId, groupId);
      return withAdvisoryLock(pool, `sync-stellar:agent:${groupId}`, () => run(userId, groupId));
    },
    async list(userId, groupId) {
      await member(userId, groupId);
      const { rows } = await pool.query<Row>(
        `SELECT ${columns} FROM agent_runs r JOIN memberships m ON m.group_id = r.group_id AND m.user_id = $2 AND m.status = 'ACTIVE'
          WHERE r.group_id = $1 ORDER BY r.created_at DESC LIMIT 20`, [groupId, userId]);
      return rows.map(toRun);
    },
  };
}
