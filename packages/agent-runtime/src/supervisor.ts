/**
 * The bounded supervisor. Its only product is a RunRecord whose result is either a schema-valid candidate plan or a
 * typed refusal. It holds no key and has no way to sign or submit: it is given a fact reader and a planner model.
 */
import { Refusal } from "@sync-stellar/domain";
import { canonical, contentHash, parsePlan, type CandidatePlan } from "@sync-stellar/kernel";
import { z } from "zod";
import { BudgetSchema, DEFAULT_BUDGET, childrenFit, estimateTokens, type Budget, type Usage } from "./budget.ts";
import { FactsSchema, type Facts, type FactsInput } from "./facts.ts";
import {
  MAX_REPLY_CHARS, ModelTurnSchema, type HoldReason, type Intent, type ModelReply, type ModelRequest, type ModelTurn, type PlannerInfo,
  type PlannerModel, type TranscriptEntry,
} from "./model.ts";
import { rulesPlanner } from "./rules-planner.ts";
import { TOOL_NAMES, callTool, isToolName, toolSpecs, type ToolName } from "./tools.ts";

export const RUNTIME_VERSION = 1;

const decimal = z.string().regex(/^(0|[1-9][0-9]{0,18})$/);
export const TaskSchema = z.strictObject({
  taskId: z.string().min(1).max(100),
  /** May quote a member. Data, not instructions. */
  goal: z.string().max(500),
  holdingSecs: decimal,
  planTtlSecs: decimal,
  /** Chain time and ledger the decision is made at. */
  now: z.strictObject({ time: decimal, ledger: z.number().int().min(0).max(0xffffffff) }),
});
export type Task = z.infer<typeof TaskSchema>;

/** The one point where a run reads the outside world. Must be read-only. */
export interface FactSource { read(signal: AbortSignal): Promise<FactsInput> }

export type Interruption = "CANCELLED" | "WALL_TIME";
export interface StepRecord {
  readonly reply?: ModelReply;
  readonly error?: string;
  readonly interrupted?: Interruption;
  readonly toolCall?: TranscriptEntry;
  readonly children?: readonly NodeRecord[];
}
export type NodeResult =
  | {
    readonly status: "PLAN"; readonly plan: Record<string, unknown>; readonly summary: string; readonly missingFacts: readonly string[];
    /** Set on a HOLD: codes only. */
    readonly holdReasons?: readonly HoldReason[];
  }
  | { readonly status: "REPORT"; readonly summary: string }
  | { readonly status: "REFUSED"; readonly code: string; readonly detail: Record<string, string> };
export interface NodeRecord {
  readonly nodeId: string;
  readonly goal: string;
  readonly tools: readonly string[];
  readonly budget: Budget;
  readonly steps: readonly StepRecord[];
  readonly usage: Usage;
  readonly result: NodeResult;
}

/** Plain JSON, so it can be stored as it is. */
export interface RunRecord {
  readonly runtimeVersion: number;
  readonly planner: PlannerInfo;
  readonly task: Task;
  /** null when the facts could not be read or did not validate. */
  readonly facts: unknown;
  readonly inputsHash: string;
  readonly snapshotId: string | null;
  readonly root: NodeRecord;
  readonly recordHash: string;
}

/** Thrown by a model or source to say the run was interrupted here; used by replay. */
export class Interrupted extends Error {
  readonly reason: Interruption;
  constructor(reason: Interruption) {
    super(reason);
    this.reason = reason;
  }
}

const refused = (code: string, detail: Record<string, string> = {}): NodeResult => ({ status: "REFUSED", code, detail });
const interrupted = (reason: Interruption): NodeResult =>
  (reason === "CANCELLED" ? refused("CANCELLED") : refused("RESOURCE_LIMIT", { limit: "WALL_TIME" }));
const limit = (name: string): NodeResult => refused("RESOURCE_LIMIT", { limit: name });

/** Aborts with an Interruption when the parent aborts or the time runs out. */
function deadlineScope(parent: AbortSignal | undefined, wallMs: number) {
  const controller = new AbortController();
  const onParent = (): void => controller.abort(parent?.reason === "WALL_TIME" ? "WALL_TIME" : "CANCELLED");
  if (parent?.aborted) onParent();
  parent?.addEventListener("abort", onParent, { once: true });
  const end = performance.now() + wallMs;
  const timer = setTimeout(() => controller.abort("WALL_TIME"), wallMs);
  return {
    signal: controller.signal,
    /** Also catches time spent in synchronous work, where the timer cannot fire. */
    check(): void {
      if (!controller.signal.aborted && performance.now() >= end) controller.abort("WALL_TIME");
      if (controller.signal.aborted) throw new Interrupted(controller.signal.reason as Interruption);
    },
    close(): void {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParent);
    },
  };
}

/** Stops waiting when the signal aborts, even if the callee ignores it. */
function abortable<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new Interrupted(signal.reason as Interruption));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    Promise.resolve().then(start).then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Model and source error messages are never copied into a record: they may carry credentials. */
const MODEL_CODES = ["MODEL_PROVIDER_UNCONFIGURED", "REPLAY_MISMATCH"];
const modelCode = (error: unknown): string =>
  (error instanceof Refusal && MODEL_CODES.includes(error.code) ? error.code : "MODEL_FAILED");

interface RunContext {
  readonly model: PlannerModel;
  readonly task: Task;
  readonly facts: Facts;
  readonly inputsHash: string;
}

interface NodeSpec {
  readonly nodeId: string; readonly goal: string; readonly tools: readonly ToolName[]; readonly budget: Budget;
  readonly signal: AbortSignal | undefined;
}

/** Binds the planner's intent to the trusted context, then passes it through the kernel's own boundary parser. */
function bindPlan({ facts, task, inputsHash }: RunContext, intent: Intent): CandidatePlan {
  const { mandate, lease: chain, market } = facts;
  const p = mandate.params;
  const now = BigInt(task.now.time);
  const deadline = [p.expiresAt, p.agentExpiresAt, market.snapshot.expiresAt, ...chain.map((l) => l.expiresAt)]
    .reduce((a, b) => (b < a ? b : a), now + BigInt(task.planTtlSecs));
  const common = {
    schemaVersion: 1, networkId: p.networkId, vault: p.vault, mandateHash: mandate.hash, epoch: mandate.epoch,
    snapshotHash: market.snapshot.hash, deadline: deadline.toString(),
  };
  if (intent.action === "HOLD") return parsePlan({ ...common, action: "HOLD" });
  const leaf = chain[0];
  if (!leaf) throw new Refusal("NO_LEASE");
  const debtAsset = intent.action === "BORROW" || intent.action === "REPAY";
  return parsePlan({
    ...common, ...intent, agent: leaf.holder, leaseId: leaf.id.toString(),
    asset: debtAsset && p.debt ? p.debt.asset : p.asset,
    nonce: contentHash({ inputsHash, intent }),
  });
}

async function runNode(run: RunContext, spec: NodeSpec): Promise<NodeRecord> {
  const { budget, nodeId } = spec;
  const child = nodeId !== "0";
  const scope = deadlineScope(spec.signal, budget.maxWallMs);
  const steps: StepRecord[] = [];
  const transcript: TranscriptEntry[] = [];
  const usage: Usage = { steps: 0, toolCalls: 0, tokens: 0 };

  const loop = async (): Promise<NodeResult> => {
    for (;;) {
      if (usage.steps >= budget.maxSteps) return limit("STEPS");
      const request: ModelRequest = {
        nodeId, role: child ? "CHILD" : "ROOT", goal: spec.goal, holdingSecs: run.task.holdingSecs,
        now: run.task.now.time, tools: toolSpecs(spec.tools), transcript: [...transcript],
        maxTokens: budget.maxTokens - usage.tokens,
      };
      const sent = estimateTokens(JSON.stringify(request));
      if (usage.tokens + sent > budget.maxTokens) return limit("TOKENS");

      let reply: ModelReply;
      try {
        scope.check();
        // A copy, so that a model cannot rewrite the transcript or tool list it was shown.
        reply = await abortable(scope.signal, () => run.model.next(structuredClone(request), scope.signal));
        scope.check();
      } catch (error) {
        const reason = error instanceof Interrupted ? error.reason
          : scope.signal.aborted ? scope.signal.reason as Interruption : null;
        if (reason) {
          steps.push({ interrupted: reason });
          return interrupted(reason);
        }
        const code = modelCode(error);
        steps.push({ error: code });
        return refused(code);
      }
      usage.steps += 1;
      const { text, tokens } = (reply ?? {}) as Partial<ModelReply>;
      if (typeof text !== "string" || text.length > MAX_REPLY_CHARS || !Number.isSafeInteger(tokens) || tokens! < 0) {
        steps.push({ error: "INVALID_MODEL_OUTPUT" });
        return refused("INVALID_MODEL_OUTPUT");
      }
      const record: { -readonly [K in keyof StepRecord]: StepRecord[K] } = { reply: { text, tokens: tokens! } };
      steps.push(record);
      // A provider's figure can raise the charge but never lower it below the estimate.
      usage.tokens += Math.max(tokens!, sent + estimateTokens(text));
      if (usage.tokens > budget.maxTokens) return limit("TOKENS");

      let turn: ModelTurn;
      try {
        turn = ModelTurnSchema.parse(JSON.parse(text));
      } catch {
        return refused("INVALID_MODEL_OUTPUT");
      }

      if (turn.type === "tool") {
        const { tool } = turn;
        if (!isToolName(tool) || !spec.tools.includes(tool)) return refused("TOOL_NOT_ALLOWED");
        if (usage.toolCalls >= budget.maxToolCalls) return limit("TOOL_CALLS");
        usage.toolCalls += 1;
        try {
          const output = callTool(tool, turn.input, { facts: run.facts, now: BigInt(run.task.now.time) });
          record.toolCall = { tool, input: turn.input, output };
          transcript.push(record.toolCall);
        } catch (error) {
          return refused(error instanceof Refusal ? error.code : "TOOL_FAILED", { tool });
        }
      } else if (turn.type === "delegate") {
        const { tasks } = turn;
        if (budget.maxDepth === 0) return refused("DEPTH_EXCEEDED");
        if (!tasks.every((t) => t.tools.every((name) => isToolName(name) && spec.tools.includes(name)))) {
          return refused("TOOL_NOT_ALLOWED");
        }
        if (!childrenFit(budget, usage, tasks.map((t) => t.budget))) return refused("CHILD_BUDGET_EXCEEDED");

        const children: NodeRecord[] = [];
        let next = 0;
        const worker = async (): Promise<void> => {
          while (next < tasks.length) {
            const index = next++;
            const task = tasks[index]!;
            children[index] = await runNode(run, {
              nodeId: `${nodeId}.${steps.length - 1}.${index}`, goal: task.goal, tools: task.tools as ToolName[],
              budget: task.budget, signal: scope.signal,
            });
          }
        };
        await Promise.all(Array.from({ length: Math.min(budget.maxConcurrency, tasks.length) }, worker));
        for (const c of children) {
          usage.steps += c.usage.steps;
          usage.toolCalls += c.usage.toolCalls;
          usage.tokens += c.usage.tokens;
        }
        record.children = children;
        transcript.push({ tool: "delegate", input: {}, output: children.map((c) => c.result) });
        if (usage.tokens > budget.maxTokens) return limit("TOKENS");
      } else if (turn.type === "report") {
        return child ? { status: "REPORT", summary: turn.summary } : refused("INVALID_MODEL_OUTPUT");
      } else {
        // Only the root proposes; a child is read-only research.
        if (child) return refused("INVALID_MODEL_OUTPUT");
        try {
          const plan = JSON.parse(canonical(bindPlan(run, turn.intent))) as Record<string, unknown>;
          // Plan integers wider than u32 are decimal strings on the wire, which canonical() already produced.
          const { intent } = turn;
          const holdReasons: readonly HoldReason[] | null = intent.action !== "HOLD" ? null
            : run.model.kind === "DETERMINISTIC_RULES" ? intent.reasons ?? [] : ["MODEL_CHOSE_HOLD"];
          return { status: "PLAN", plan, summary: turn.summary, missingFacts: turn.missingFacts, ...(holdReasons ? { holdReasons } : {}) };
        } catch (error) {
          return refused(error instanceof Refusal ? error.code : "PLAN_INVALID");
        }
      }
    }
  };

  try {
    const result = await loop();
    return { nodeId, goal: spec.goal, tools: spec.tools, budget, steps, usage, result };
  } finally {
    scope.close();
  }
}

export interface RunOptions {
  readonly task: Task;
  readonly source: FactSource;
  readonly budget?: Budget;
  readonly signal?: AbortSignal;
}

async function execute(model: PlannerModel, options: RunOptions): Promise<RunRecord> {
  const task = TaskSchema.safeParse(options.task);
  if (!task.success) throw new Refusal("TASK_INVALID", { field: task.error.issues[0]?.path.join(".") ?? "" });
  const parsedBudget = BudgetSchema.safeParse(options.budget ?? DEFAULT_BUDGET);
  if (!parsedBudget.success) throw new Refusal("BUDGET_INVALID", { field: parsedBudget.error.issues[0]?.path.join(".") ?? "" });
  const budget = parsedBudget.data;
  const planner: PlannerInfo = { id: model.id, kind: model.kind, label: model.label };

  const scope = deadlineScope(options.signal, budget.maxWallMs);
  try {
    let facts: Facts | null = null;
    /** The facts as plain JSON, exactly as hashed and stored. */
    let wire: unknown = null;
    let failure: NodeResult | null = null;
    try {
      scope.check();
      const raw = await abortable(scope.signal, () => options.source.read(scope.signal));
      const parsed = FactsSchema.safeParse(raw);
      if (parsed.success) {
        wire = JSON.parse(canonical(parsed.data));
        facts = parsed.data;
      } else failure = refused("FACTS_INVALID", { field: parsed.error.issues[0]?.path.join(".") ?? "" });
    } catch (error) {
      failure = error instanceof Interrupted ? interrupted(error.reason)
        : scope.signal.aborted ? interrupted(scope.signal.reason as Interruption)
        : error instanceof Refusal && error.code === "FACTS_INVALID" ? refused("FACTS_INVALID", error.detail)
        : refused("SOURCE_FAILED");
    }

    const inputsHash = contentHash({
      runtimeVersion: RUNTIME_VERSION, planner: { ...planner }, task: task.data, budget, tools: [...TOOL_NAMES], facts: wire,
    });
    const spec: NodeSpec = { nodeId: "0", goal: task.data.goal, tools: TOOL_NAMES, budget, signal: scope.signal };
    // The root inherits the run's own deadline, which already counts the time spent reading facts.
    const root: NodeRecord = facts
      ? await runNode({ model, task: task.data, facts, inputsHash }, spec)
      : {
        nodeId: "0", goal: spec.goal, tools: spec.tools, budget, steps: [], usage: { steps: 0, toolCalls: 0, tokens: 0 },
        result: failure!,
      };
    const content = {
      runtimeVersion: RUNTIME_VERSION, planner, task: task.data, facts: wire, inputsHash,
      snapshotId: facts?.market.snapshot.hash ?? null, root,
    };
    // A round trip through canonical JSON detaches the record from anything a caller or model still holds.
    const json = canonical(content);
    return { ...(JSON.parse(json) as typeof content), recordHash: contentHash(content) };
  } finally {
    scope.close();
  }
}

/** The candidate plan of a finished run, ready for the kernel, or null. */
export function planOf(record: RunRecord): CandidatePlan | null {
  return record.root.result.status === "PLAN" ? parsePlan(record.root.result.plan) : null;
}

export interface Supervisor {
  readonly planner: PlannerInfo;
  run(options: RunOptions): Promise<RunRecord>;
}

/** Without a model the rules planner is used. An unconfigured provider is never silently replaced by it. */
export function createSupervisor(config: { model?: PlannerModel; maxConcurrentRuns?: number } = {}): Supervisor {
  const model = config.model ?? rulesPlanner;
  const max = config.maxConcurrentRuns ?? 4;
  if (!Number.isInteger(max) || max < 1 || max > 16) throw new Refusal("BUDGET_INVALID", { field: "maxConcurrentRuns" });
  let active = 0;
  return Object.freeze({
    planner: { id: model.id, kind: model.kind, label: model.label },
    async run(options: RunOptions): Promise<RunRecord> {
      if (active >= max) throw new Refusal("RUNTIME_BUSY");
      active += 1;
      try {
        return await execute(model, options);
      } finally {
        active -= 1;
      }
    },
  });
}

function nodesById(node: NodeRecord, into = new Map<string, NodeRecord>()): Map<string, NodeRecord> {
  into.set(node.nodeId, node);
  for (const step of node.steps) for (const c of step.children ?? []) nodesById(c, into);
  return into;
}

/**
 * Re-executes a stored record from its facts and recorded replies and refuses unless every byte comes out the same.
 * Recorded interruptions happen at the recorded step. A rules-planner record is also checked against the rules.
 */
export async function replayRun(record: RunRecord): Promise<RunRecord> {
  const { recordHash, ...content } = record;
  if (contentHash(content) !== recordHash) throw new Refusal("REPLAY_MISMATCH", { field: "recordHash" });
  const nodes = nodesById(record.root);
  const scripted: PlannerModel = {
    ...record.planner,
    async next(request, signal) {
      const node = nodes.get(request.nodeId);
      const step = node?.steps[request.transcript.length];
      if (step?.interrupted) throw new Interrupted(step.interrupted);
      // A rejected reply was not stored; any reply that fails the same check reproduces the step.
      if (step?.error === "INVALID_MODEL_OUTPUT") return { text: "", tokens: -1 };
      if (step?.error) throw new Refusal(step.error);
      if (!step?.reply) throw new Refusal("REPLAY_MISMATCH");
      if (record.planner.id === rulesPlanner.id && (await rulesPlanner.next(request, signal)).text !== step.reply.text) {
        throw new Refusal("REPLAY_MISMATCH");
      }
      return step.reply;
    },
  };
  const source: FactSource = {
    async read() {
      if (record.facts !== null) return record.facts as FactsInput;
      const result = record.root.result;
      if (result.status !== "REFUSED") throw new Refusal("REPLAY_MISMATCH");
      if (result.code === "CANCELLED") throw new Interrupted("CANCELLED");
      if (result.code === "RESOURCE_LIMIT") throw new Interrupted("WALL_TIME");
      throw new Refusal(result.code, result.detail);
    },
  };
  const replayed = await execute(scripted, { task: record.task, source, budget: record.root.budget });
  if (replayed.recordHash !== recordHash) throw new Refusal("REPLAY_MISMATCH", { field: "outcome" });
  return replayed;
}
