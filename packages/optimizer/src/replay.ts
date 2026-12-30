import { Refusal } from "@sync-stellar/domain";
import { canonical, contentHash } from "@sync-stellar/kernel";
import { normalise, optimise } from "./solve.ts";
import { SOLVER_VERSION, type Plan, type Request } from "./types.ts";

/** Fields that are bigint in a Request, by name. Canonical JSON writes them as decimal strings. */
const BIG = new Set([
  "idle", "value", "debt", "pendingExitClaims", "periodSpent", "amount", "maxDebt", "maxAction", "maxPeriodSpend",
  "periodSecs", "agentBudget", "agentExpiresAt", "oracleMaxAge", "approvalDeadline", "expiresAt", "maxAge",
  "oldestFeedTime", "now", "horizonSecs", "budgetRemaining", "fixedFeeAtoms", "safetyMarginAtoms", "maxExitAtoms",
  "rateWad", "basisSecs", "returnToMaturityWad", "maturity", "incentiveAprWad", "leaseId",
]);

/** The exact bytes that `inputHash` is the sha256 of. */
export function serializeRequest(request: Request): string {
  return canonical({ solverVersion: SOLVER_VERSION, ...normalise(request) });
}

export interface Replayed { readonly plan: Plan; readonly planHash: string }

/** Re-solves from stored bytes. Refuses another solver version or bytes that do not reproduce exactly. */
export function replay(bytes: string): Replayed {
  let request: Request;
  try {
    const { solverVersion, ...stored } = JSON.parse(bytes, (key, v: unknown) =>
      (BIG.has(key) && typeof v === "string" ? BigInt(v) : v)) as Request & { solverVersion: string };
    if (solverVersion !== SOLVER_VERSION) throw new Refusal("SOLVER_VERSION_MISMATCH", { stored: solverVersion });
    request = stored;
    if (serializeRequest(request) !== bytes) throw new Refusal("REPLAY_INPUT_MISMATCH");
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal("REPLAY_INPUT_MISMATCH");
  }
  const plan = optimise(request);
  return { plan, planHash: contentHash(plan) };
}
