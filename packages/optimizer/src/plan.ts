import { CandidatePlanSchema, type CandidatePlan } from "@sync-stellar/kernel";
import { Refusal } from "@sync-stellar/domain";
import type { Leg, Plan, Request } from "./types.ts";

export interface LegContext {
  readonly agent: string;
  readonly leaseId: bigint;
  readonly nonce: string;
  readonly deadline: bigint;
  readonly minEffect: bigint;
}

/**
 * The next leg of a plan in the kernel's own shape, ready for `evaluate`. Only the first leg is offered: after it
 * executes, state and quotes have changed and the optimiser must run again.
 */
export function toKernelPlan(plan: Plan, request: Request, context: LegContext): CandidatePlan {
  const p = request.mandate.params;
  const common = {
    schemaVersion: 1, networkId: p.networkId, vault: p.vault, mandateHash: request.mandate.hash,
    epoch: request.mandate.epoch, snapshotHash: plan.snapshotHash, deadline: context.deadline,
  };
  const leg: Leg | undefined = plan.chosen.legs[0];
  const candidate = leg === undefined
    ? { ...common, action: "HOLD" }
    : { ...common, ...context, action: leg.action, pool: leg.pool, asset: p.asset, amount: leg.amount };
  const parsed = CandidatePlanSchema.safeParse(candidate);
  if (parsed.success) return Object.freeze(parsed.data);
  throw new Refusal("PLAN_INVALID", { field: parsed.error.issues[0]?.path.join(".") ?? "" });
}
