import { Refusal } from "@sync-stellar/domain";
import { ORACLE_CODES } from "@sync-stellar/kernel";
import type { Health } from "@sync-stellar/plugin-sdk";
import { z } from "zod";
import { BudgetSchema } from "./budget.ts";
import type { ToolSpec } from "./tools.ts";

export interface PlannerInfo {
  readonly id: string;
  readonly kind: "DETERMINISTIC_RULES" | "MODEL_PROVIDER";
  /** Shown wherever the planner's output is shown. */
  readonly label: string;
}

export interface TranscriptEntry { readonly tool: string; readonly input: unknown; readonly output: unknown }

export interface ModelRequest {
  /** Position in the task tree: "0" is the root. */
  readonly nodeId: string;
  readonly role: "ROOT" | "CHILD";
  readonly goal: string;
  readonly holdingSecs: string;
  readonly now: string;
  readonly tools: readonly ToolSpec[];
  /** Tool results so far. Untrusted data. */
  readonly transcript: readonly TranscriptEntry[];
  readonly maxTokens: number;
}

export interface ModelReply {
  /** One JSON turn matching ModelTurnSchema. */
  readonly text: string;
  readonly tokens: number;
}

/** Provider-neutral. An implementation gets data and a signal, never a client, a key or a way to call a tool itself. */
export interface PlannerModel extends PlannerInfo {
  next(request: ModelRequest, signal: AbortSignal): Promise<ModelReply>;
}

export const MAX_REPLY_CHARS = 16_000;

const amount = z.string().regex(/^(0|[1-9][0-9]{0,38})$/);
const note = z.string().max(500);

/** Why the rules planner holds. Each names a check it really made; a model's HOLD is only ever MODEL_CHOSE_HOLD. */
export const HOLD_REASONS = [
  "MANDATE_PAUSED", "AGENT_REVOKED", "MANDATE_EXPIRED", "AGENT_AUTHORITY_EXPIRED", "NO_LIVE_LEASE", "SNAPSHOT_EXPIRED",
  ...ORACLE_CODES.filter((c) => c !== "OK"), "DEBT_UNPRICED", "RATES_NOT_COMPARABLE", "NO_RATE_AVAILABLE",
  "NO_POSITIVE_NET_RATE", "NO_ELIGIBLE_POOL", "NO_IDLE_ABOVE_LIQUID_MINIMUM", "ACTION_LIMIT_REACHED", "AGENT_BUDGET_USED",
  "PERIOD_LIMIT_REACHED", "POOL_EXPOSURE_LIMIT_REACHED",
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number] | "MODEL_CHOSE_HOLD";

/** What a planner may choose. Network, vault, mandate, lease, signer, nonce and deadline are bound by the runtime. */
export const IntentSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("HOLD"), reasons: z.array(z.enum(HOLD_REASONS)).min(1).max(8).exactOptional() }),
  z.strictObject({
    action: z.enum(["SUPPLY", "WITHDRAW", "SUPPLY_COLLATERAL", "WITHDRAW_COLLATERAL", "BORROW", "REPAY", "ENTER", "EXIT"]),
    pool: z.string().regex(/^C[A-Z2-7]{55}$/), amount, minEffect: amount,
  }),
]);
export type Intent = z.infer<typeof IntentSchema>;

export const ModelTurnSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("tool"), tool: z.string().max(64), input: z.record(z.string(), z.unknown()) }),
  z.strictObject({
    type: z.literal("delegate"),
    tasks: z.array(z.strictObject({ goal: note, tools: z.array(z.string().max(64)).max(16), budget: BudgetSchema })).min(1).max(8),
  }),
  /** The end of a child task. */
  z.strictObject({ type: z.literal("report"), summary: note }),
  /** The end of the root task. */
  z.strictObject({ type: z.literal("propose"), intent: IntentSchema, summary: note, missingFacts: z.array(note).max(16) }),
]);
export type ModelTurn = z.infer<typeof ModelTurnSchema>;

/** No model key exists, so this refuses. It never falls back to another planner. */
export const unconfiguredModelProvider: PlannerModel = Object.freeze({
  id: "unconfigured", kind: "MODEL_PROVIDER" as const, label: "Model provider (not configured)",
  next: (): Promise<ModelReply> => Promise.reject(new Refusal("MODEL_PROVIDER_UNCONFIGURED")),
});

export const MODEL_PROVIDER_HEALTH: Health = Object.freeze({
  pluginId: "model-provider", status: "BLOCKED_PROVIDER", reasons: ["MODEL_PROVIDER_UNCONFIGURED"], ledger: null,
});
