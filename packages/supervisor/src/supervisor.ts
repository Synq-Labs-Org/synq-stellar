/**
 * The bounded supervisor of chapter 09: research and risk children, the planner, then the kernel as the deterministic
 * gate. Its only products are a candidate plan bound to a snapshot, a HOLD or a refusal, plus a trace.
 *
 * Tasks are created from the caller's authenticated request alone. No source content is read for instructions,
 * capabilities, recipients or tasks; chat and paid research are not handed to the planner at all.
 */
import {
  createSupervisor, FactsSchema, planOf, type FactsInput, type PlannerInfo, type PlannerModel,
} from "@sync-stellar/agent-runtime";
import { Refusal } from "@sync-stellar/domain";
import { canonical, evaluate, type CandidatePlan } from "@sync-stellar/kernel";
import { z } from "zod";
import { abortable, errorCode, type AdapterSet, type CapabilityStatus } from "./adapters.ts";
import { CAPABILITIES, isReadCapability, type Capability, type Role } from "./capability.ts";
import { FindingsSchema, type ChildContext, type ChildProgram, type Findings, type SourceRef } from "./children/context.ts";
import { research } from "./children/research.ts";
import { risk } from "./children/risk.ts";
import type { VaultLocks } from "./locks.ts";
import type { Provenance, Sourced } from "./provenance.ts";
import { laneRunner, type ChildRunner } from "./runner.ts";
import { createTaskTree, DEFAULT_LIMITS, type Limits, type TaskNode, type TaskRecord } from "./task.ts";
import { TraceSchema, type Trace } from "./trace.ts";

export const TRIGGERS = ["SCHEDULE", "MANDATE_CHANGE", "MARKET_CHANGE", "WITHDRAWAL_PRESSURE", "MEMBER_REQUEST"] as const;

const decimal = z.string().regex(/^(0|[1-9][0-9]{0,18})$/);
/** Built by the server from an authenticated session or its own scheduler. It has no free-text field. */
export const RequestSchema = z.strictObject({
  taskId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/i),
  trigger: z.enum(TRIGGERS),
  networkId: z.string().regex(/^[0-9a-f]{64}$/),
  vault: z.string().regex(/^C[A-Z2-7]{55}$/),
  holdingSecs: decimal,
  planTtlSecs: decimal,
  now: z.strictObject({ time: decimal, ledger: z.number().int().min(0).max(0xffffffff) }),
});
export type SupervisorRequest = z.infer<typeof RequestSchema>;

const GOAL = "Decide whether to move idle capital within the mandate.";
const PLANNER_BUDGET = Object.freeze({
  maxSteps: 8, maxWallMs: 30_000, maxToolCalls: 8, maxTokens: 200_000, maxConcurrency: 1, maxDepth: 0,
});

export interface LineageStore { save(records: readonly TaskRecord[]): Promise<void> }

export interface ChildSpec {
  readonly role: Extract<Role, "RESEARCH" | "RISK">;
  readonly capabilities: readonly Capability[];
  readonly program: ChildProgram;
  readonly limits?: Partial<Limits>;
}

export const DEFAULT_CHILDREN: readonly ChildSpec[] = Object.freeze([
  { role: "RESEARCH", capabilities: ["read:market", "read:research"], program: research },
  { role: "RISK", capabilities: ["read:market"], program: risk },
] as const);

export interface SupervisorConfig {
  readonly adapters: () => AdapterSet;
  readonly locks: VaultLocks;
  readonly lineage: LineageStore;
  /** Defaults to agent-runtime's rules planner. A model goes here and nowhere else. */
  readonly model?: PlannerModel;
  readonly children?: readonly ChildSpec[];
  readonly limits?: Limits;
  /** What this supervisor was authorised to read. Defaults to all reads. */
  readonly capabilities?: readonly Capability[];
  readonly runner?: ChildRunner;
}

export interface SupervisorResult {
  /** Set only when kind is PLAN: it passed the kernel and holds the vault's claim. */
  readonly plan: CandidatePlan | null;
  readonly trace: Trace;
}

export interface Supervisor {
  run(request: SupervisorRequest, signal?: AbortSignal): Promise<SupervisorResult>;
  /** Cancels a running task and everything below it. */
  cancel(taskId: string): boolean;
}

interface Outcome { readonly plan: CandidatePlan | null; readonly kind: Trace["outcome"]["kind"]; readonly reasons: readonly string[] }
const refusedWith = (...reasons: string[]): Outcome => ({ plan: null, kind: "REFUSED", reasons });

export function createSupervisorService(config: SupervisorConfig): Supervisor {
  const planner = createSupervisor(config.model ? { model: config.model } : {});
  const runner = config.runner ?? laneRunner;
  const running = new Map<string, TaskNode>();

  async function run(input: SupervisorRequest, signal?: AbortSignal): Promise<SupervisorResult> {
    const parsed = RequestSchema.safeParse(input);
    if (!parsed.success) throw new Refusal("TASK_INVALID", { field: parsed.error.issues[0]?.path.join(".") ?? "" });
    const request = parsed.data;
    if (running.has(request.taskId)) throw new Refusal("TASK_DUPLICATE");

    const tree = createTaskTree(
      request.taskId, config.capabilities ?? CAPABILITIES, config.limits ?? DEFAULT_LIMITS, signal,
    );
    const root = tree.root;
    running.set(root.id, root);
    const adapters = config.adapters();
    const sources = new Map<string, Provenance>();
    let snapshotId: string | null = null;
    let plannerInfo: PlannerInfo | null = null;
    let claimed = false;
    /** Conditions found inside the data, shown beside the adapter statuses. */
    const degraded: CapabilityStatus[] = [];

    const readAs = async (node: TaskNode, id: string): Promise<Sourced> => {
      const expected = adapters.expected.find((e) => e.id === id);
      // Unknown and ungranted look the same to the reader.
      if (!expected || !node.capabilities.includes(expected.capability)) throw new Refusal("CAPABILITY_DENIED");
      node.charge(adapters.cost(id));
      const result = await adapters.read(id, node.signal);
      sources.set(`${id} ${result.provenance.contentHash}`, result.provenance);
      return result;
    };

    const refs = (capabilities: readonly Capability[]): SourceRef[] => adapters.expected
      .filter((e) => capabilities.includes(e.capability))
      .map((e) => ({ id: e.id, capability: e.capability, ...(e.pool ? { pool: e.pool } : {}) }));

    async function children(): Promise<Findings["flags"]> {
      const flags: Findings["flags"] = [];
      const specs = (config.children ?? DEFAULT_CHILDREN).map((spec) => {
        const capabilities = spec.capabilities.filter((c) => root.capabilities.includes(c));
        return { spec, node: root.spawn(spec.role, capabilities, spec.limits) };
      });
      await config.lineage.save(tree.records());
      const jobs = specs.map(({ spec, node }) => async (): Promise<void> => {
        const context: ChildContext = Object.freeze({
          taskId: node.id, capabilities: node.capabilities, sources: Object.freeze(refs(node.capabilities.filter(isReadCapability))),
          signal: node.signal, read: (id: string) => readAs(node, id),
        });
        try {
          node.check();
          const findings = FindingsSchema.safeParse(await abortable(node.signal, () => spec.program(context)));
          if (!findings.success) return node.finish("FAILED", "CHILD_OUTPUT_INVALID");
          node.check();
          flags.push(...findings.data.flags);
          node.finish("DONE");
        } catch (error) {
          const why = node.signal.aborted ? node.signal.reason as "CANCELLED" | "TIMED_OUT" : "FAILED";
          node.finish(why, errorCode(error, "CHILD_FAILED"));
        }
      });
      await runner.run(jobs, { concurrency: root.limits.maxChildren, signal: root.signal });
      // Jobs the runner never started were cancelled before dispatch.
      for (const { node } of specs) node.finish("CANCELLED", "CANCELLED");
      return flags;
    }

    async function decide(): Promise<Outcome> {
      await adapters.probe(root.signal);
      root.check();
      const missing = adapters.statuses().filter((s) => s.required && s.status !== "AVAILABLE");
      if (missing.length > 0) return refusedWith("REQUIRED_CAPABILITY_UNAVAILABLE");

      // Before any fact is read, so that anything settling from here on makes the plan stale.
      const generation = await config.locks.generation(request);
      const flags = await children();
      root.check();

      const node = root.spawn("PLANNER", ["read:mandate", "read:vault", "read:market", "plan:propose"].filter(
        (c) => root.capabilities.includes(c as Capability)), { maxToolCalls: 24, maxCostUnits: 40 });
      await config.lineage.save(tree.records());
      try {
        const data = async (id: string): Promise<unknown> => (await readAs(node, id)).data;
        const rates: unknown[] = [];
        for (const e of adapters.expected) {
          if (!e.pool || flags.some((f) => f.pool === e.pool)) continue;
          try {
            const quote = (await data(e.id)) as Record<string, unknown>;
            // The pool is the one the source is registered for; a quote cannot speak for another.
            rates.push({ pool: e.pool, quote: { ...quote, id: e.pool } });
          } catch (error) {
            if (!(error instanceof Refusal) || error.code !== "CAPABILITY_UNAVAILABLE") throw error;
          }
        }
        const facts = FactsSchema.safeParse({
          mandate: await data("mandate"), vault: await data("vault"), lease: await data("lease"),
          market: { snapshot: await data("market-snapshot"), rates }, messages: [],
        });
        if (!facts.success) {
          node.finish("FAILED", "FACTS_INVALID");
          return refusedWith("FACTS_INVALID");
        }
        const { mandate, vault, lease, market } = facts.data;
        const { networkId, vault: address } = mandate.params;
        if (address !== request.vault || networkId !== request.networkId || vault.vault !== request.vault) {
          node.finish("FAILED", "VAULT_MISMATCH");
          return refusedWith("VAULT_MISMATCH");
        }
        snapshotId = market.snapshot.hash;
        if (market.snapshot.oracle.code !== "OK") {
          degraded.push({
            id: "price-feed", capability: "read:market", required: false, status: "DEGRADED", reasons: [market.snapshot.oracle.code],
          });
        }

        const record = await planner.run({
          task: {
            taskId: request.taskId, goal: GOAL, holdingSecs: request.holdingSecs, planTtlSecs: request.planTtlSecs, now: request.now,
          },
          source: { read: async () => JSON.parse(canonical(facts.data)) as FactsInput },
          // Fixed, because the budget is part of the inputs the action nonce is derived from. The task's signal holds the
          // real deadline.
          budget: PLANNER_BUDGET,
          signal: node.signal,
        });
        plannerInfo = record.planner;
        node.check();
        const result = record.root.result;
        if (result.status === "REFUSED") {
          node.finish("FAILED", errorCode(new Refusal(result.code), "PLAN_INVALID"));
          return refusedWith(errorCode(new Refusal(result.code), "PLAN_INVALID"));
        }
        node.finish("DONE");
        const plan = planOf(record);
        if (!plan) return refusedWith("PLAN_INVALID");

        const now = { time: BigInt(request.now.time), ledger: request.now.ledger };
        const verdict = evaluate(plan, mandate, vault, lease, market.snapshot, now);
        if (verdict.verdict === "DENY") return refusedWith(...verdict.reasons);
        if (plan.action === "HOLD") {
          // What the planner decided on, and what the children flagged in the same data.
          return { plan: null, kind: "HOLD", reasons: [...new Set([...flags.map((f) => f.code), ...((result.status === "PLAN" && result.holdReasons) || [])])].sort() };
        }
        root.check();
        await config.locks.claim({
          networkId, vault: address, taskId: request.taskId, snapshotHash: plan.snapshotHash,
          ledgerFrom: market.snapshot.ledgerFrom, generation, ttlMs: Number(plan.deadline - now.time) * 1000,
        });
        claimed = true;
        root.check();
        return { plan, kind: "PLAN", reasons: [] };
      } finally {
        node.finish(node.signal.aborted ? "CANCELLED" : "FAILED", "PLANNER_FAILED");
      }
    }

    try {
      await config.lineage.save(tree.records());
      let outcome: Outcome;
      try {
        outcome = await decide();
        root.finish("DONE");
      } catch (error) {
        const why = root.signal.aborted ? root.signal.reason as "CANCELLED" | "TIMED_OUT" : "FAILED";
        const code = root.signal.aborted ? (why === "TIMED_OUT" ? "TIME_LIMIT" : "CANCELLED") : errorCode(error, "SUPERVISOR_FAILED");
        outcome = refusedWith(code);
        root.finish(why, code);
        if (claimed) await config.locks.abandon(request.taskId);
      }
      try {
        await config.lineage.save(tree.records());
        const { plan } = outcome;
        const trace = TraceSchema.parse({
          traceVersion: 1,
          taskId: request.taskId,
          trigger: request.trigger,
          dataOrigin: sources.size === 0 ? "NONE" : [...sources.values()].some((s) => s.origin === "FIXTURE") ? "FIXTURE" : "LIVE",
          planner: plannerInfo,
          snapshotId,
          tasks: tree.records().map((r) => ({
            taskId: r.taskId, parentId: r.parentId, role: r.role, depth: r.depth, capabilities: r.capabilities, status: r.status,
            reason: r.reason, toolCalls: r.toolCalls, costUnits: r.costUnits, durationMs: r.durationMs,
          })),
          sources: [...sources.values()].map(({ source, sourceClass, trust, origin, contentHash }) =>
            ({ source, sourceClass, trust, origin, contentHash })),
          capabilities: [...adapters.statuses(), ...degraded],
          outcome: {
            kind: outcome.kind, reasons: outcome.reasons,
            move: plan && plan.action !== "HOLD"
              ? { action: plan.action, pool: plan.pool, amount: plan.amount.toString(), deadline: plan.deadline.toString() }
              : null,
          },
        });
        return { plan, trace };
      } catch (error) {
        // A plan the caller never receives must not keep the vault.
        if (claimed) await config.locks.abandon(request.taskId);
        throw error;
      }
    } finally {
      running.delete(root.id);
    }
  }

  return {
    run,
    cancel(taskId) {
      const node = running.get(taskId);
      node?.cancel();
      return node !== undefined;
    },
  };
}
