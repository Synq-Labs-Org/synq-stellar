/**
 * Task lineage, limits and cancellation. A child's share is reserved from its parent before it is dispatched and the
 * unused part is returned when it finishes. Cancelling a task aborts every task below it.
 */
import { Refusal } from "@sync-stellar/domain";
import { narrow, ROLE_CEILING, type Capability, type Role } from "./capability.ts";

export interface Limits {
  /** Levels of delegation below this task. */
  readonly maxDepth: number;
  /** Direct children unfinished at one time. MAX_TASKS_PER_TREE bounds the total. */
  readonly maxChildren: number;
  readonly maxWallMs: number;
  readonly maxToolCalls: number;
  /** Declared cost units of the reads made. */
  readonly maxCostUnits: number;
}

/** Hard ceilings no caller can raise (chapter 09). */
export const CEILING: Limits = Object.freeze({
  maxDepth: 2, maxChildren: 4, maxWallMs: 120_000, maxToolCalls: 64, maxCostUnits: 1_000,
});
export const DEFAULT_LIMITS: Limits = Object.freeze({
  maxDepth: 2, maxChildren: 4, maxWallMs: 60_000, maxToolCalls: 40, maxCostUnits: 100,
});
export const DEFAULT_CHILD_LIMITS: Limits = Object.freeze({
  maxDepth: 0, maxChildren: 0, maxWallMs: 30_000, maxToolCalls: 5, maxCostUnits: 10,
});
export const MAX_TASKS_PER_TREE = 16;

export type TaskStatus = "RUNNING" | "DONE" | "FAILED" | "CANCELLED" | "TIMED_OUT";

export interface TaskRecord {
  readonly taskId: string;
  readonly parentId: string | null;
  readonly rootId: string;
  readonly role: Role;
  readonly depth: number;
  readonly capabilities: readonly Capability[];
  readonly limits: Limits;
  readonly status: TaskStatus;
  /** A stable code, never free text. */
  readonly reason: string | null;
  readonly toolCalls: number;
  readonly costUnits: number;
  readonly durationMs: number | null;
}

export interface TaskNode {
  readonly id: string;
  readonly signal: AbortSignal;
  readonly capabilities: readonly Capability[];
  readonly limits: Limits;
  record(): TaskRecord;
  spawn(role: Role, capabilities: readonly string[], limits?: Partial<Limits>): TaskNode;
  /** Charges one read before it is made. */
  charge(costUnits: number): void;
  remainingMs(): number;
  /** Throws when the task was cancelled or ran out of time. */
  check(): void;
  cancel(): void;
  finish(status: TaskStatus, reason?: string): void;
}

export interface TaskTree {
  readonly root: TaskNode;
  records(): readonly TaskRecord[];
}

function validLimits(limits: Limits): void {
  for (const key of Object.keys(CEILING) as (keyof Limits)[]) {
    const value = limits[key];
    if (!Number.isSafeInteger(value) || value < 0 || value > CEILING[key]) throw new Refusal("LIMITS_INVALID", { field: key });
  }
}

export function createTaskTree(
  rootId: string, capabilities: readonly Capability[], limits: Limits = DEFAULT_LIMITS, parentSignal?: AbortSignal,
): TaskTree {
  validLimits(limits);
  const nodes: TaskNode[] = [];

  function make(
    id: string, parentId: string | null, role: Role, depth: number, caps: readonly Capability[], own: Limits,
    above: AbortSignal | undefined, settle: (toolCalls: number, costUnits: number) => void,
  ): TaskNode {
    const controller = new AbortController();
    const onAbove = (): void => controller.abort(above?.reason === "TIMED_OUT" ? "TIMED_OUT" : "CANCELLED");
    if (above?.aborted) onAbove();
    above?.addEventListener("abort", onAbove, { once: true });
    const started = performance.now();
    const timer = setTimeout(() => controller.abort("TIMED_OUT"), own.maxWallMs);
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });

    let status: TaskStatus = "RUNNING";
    let reason: string | null = null;
    let durationMs: number | null = null;
    let live = 0;
    const below: TaskNode[] = [];
    const used = { toolCalls: 0, costUnits: 0 };
    const reserved = { toolCalls: 0, costUnits: 0 };

    const node: TaskNode = {
      id, signal: controller.signal, capabilities: caps, limits: own,
      record: () => ({
        taskId: id, parentId, rootId, role, depth, capabilities: caps, limits: own, status, reason,
        toolCalls: used.toolCalls, costUnits: used.costUnits, durationMs,
      }),
      remainingMs: () => Math.max(0, own.maxWallMs - (performance.now() - started)),
      check() {
        if (!controller.signal.aborted && performance.now() - started >= own.maxWallMs) controller.abort("TIMED_OUT");
        if (controller.signal.aborted) throw new Refusal(controller.signal.reason === "TIMED_OUT" ? "TIME_LIMIT" : "CANCELLED");
        if (status !== "RUNNING") throw new Refusal("TASK_FINISHED");
      },
      charge(costUnits) {
        node.check();
        if (!Number.isSafeInteger(costUnits) || costUnits < 0) throw new Refusal("LIMITS_INVALID", { field: "costUnits" });
        if (used.toolCalls + reserved.toolCalls + 1 > own.maxToolCalls) throw new Refusal("TOOL_CALL_LIMIT");
        if (used.costUnits + reserved.costUnits + costUnits > own.maxCostUnits) throw new Refusal("COST_LIMIT");
        used.toolCalls += 1;
        used.costUnits += costUnits;
      },
      spawn(childRole, requested, override = {}) {
        node.check();
        if (!caps.includes("delegate")) throw new Refusal("CAPABILITY_DENIED", { capability: "delegate" });
        if (own.maxDepth === 0) throw new Refusal("DEPTH_LIMIT");
        if (live >= own.maxChildren || nodes.length >= MAX_TASKS_PER_TREE) throw new Refusal("CHILD_LIMIT");
        const granted = narrow(caps, childRole, requested);
        const want: Limits = { ...DEFAULT_CHILD_LIMITS, ...override };
        validLimits(want);
        const childLimits: Limits = Object.freeze({ ...want, maxWallMs: Math.min(want.maxWallMs, Math.floor(node.remainingMs())) });
        if (childLimits.maxDepth >= own.maxDepth) throw new Refusal("DEPTH_LIMIT");
        if (childLimits.maxChildren > own.maxChildren) throw new Refusal("CHILD_LIMIT");
        if (used.toolCalls + reserved.toolCalls + childLimits.maxToolCalls > own.maxToolCalls) throw new Refusal("TOOL_CALL_LIMIT");
        if (used.costUnits + reserved.costUnits + childLimits.maxCostUnits > own.maxCostUnits) throw new Refusal("COST_LIMIT");
        live += 1;
        reserved.toolCalls += childLimits.maxToolCalls;
        reserved.costUnits += childLimits.maxCostUnits;
        const childNode = make(`${id}.${below.length + 1}`, id, childRole, depth + 1, granted, childLimits, controller.signal, (toolCalls, costUnits) => {
          live -= 1;
          reserved.toolCalls -= childLimits.maxToolCalls;
          reserved.costUnits -= childLimits.maxCostUnits;
          used.toolCalls += toolCalls;
          used.costUnits += costUnits;
        });
        below.push(childNode);
        return childNode;
      },
      cancel: () => controller.abort("CANCELLED"),
      finish(to, why) {
        if (status !== "RUNNING") return;
        // Lineage must not show work still running under a finished task.
        for (const c of below) c.finish("CANCELLED", "PARENT_FINISHED");
        status = to;
        reason = why ?? null;
        durationMs = Math.round(performance.now() - started);
        clearTimeout(timer);
        above?.removeEventListener("abort", onAbove);
        // Anything still running below a finished task is cancelled.
        controller.abort("CANCELLED");
        settle(used.toolCalls, used.costUnits);
      },
    };
    nodes.push(node);
    return node;
  }

  const root = make(rootId, null, "SUPERVISOR", 0, Object.freeze(ROLE_CEILING.SUPERVISOR.filter((c) => capabilities.includes(c))),
    Object.freeze({ ...limits }), parentSignal, () => {});
  return { root, records: () => nodes.map((n) => n.record()) };
}
