/**
 * A lending agent that saw a move turn out differently than it expected lends nothing more for that group. An operator
 * may lift that hold after looking at the figures, with a reason the group reads. It covers only the moves looked at: a
 * later one holds the group again. It changes nothing else, neither the signed rules nor the contracts' limits, a
 * stopped agent or a paused group. Nothing lifts it by itself, and nothing the web server imports reaches this.
 */
import { REVIEWED_COINS } from "@sync-stellar/schemas";
import { Refusal } from "@sync-stellar/domain";
import { withAdvisoryLock, withTransaction, type Pool, type Queryable } from "@sync-stellar/ledger";

export interface Mismatch {
  readonly executionId: string;
  readonly at: string;
  readonly action: string;
  readonly asset: "USDC" | "XLM" | "EURC";
  /** The least the vault was to report, in atoms. */
  readonly expectedAtoms: string | null;
  /** What it reported, or null when nothing could be read. */
  readonly seenAtoms: string | null;
  readonly permissionUsed: boolean | null;
}

/** The moves of a group that still hold its agent. */
export async function outstanding(db: Queryable, groupId: string): Promise<Mismatch[]> {
  const { rows } = await db.query<{
    id: string; updated_at: Date; kind: string; action: string | null; expected: string | null; asset: string | null; usdc: string | null;
    observed: { vaultEffect?: string | null; nonceConsumed?: boolean } | null;
  }>(
    `SELECT e.id, e.updated_at, e.kind, p.body->>'action' AS action, p.body->>'asset' AS asset, a.usdc,
            COALESCE(p.body->>'minEffect', e.expected->'request'->'ticket'->>'minEffect') AS expected, e.effect->'observed' AS observed
       FROM executions e JOIN plans p ON p.id = e.plan_id AND p.group_id = e.group_id LEFT JOIN asset_groups a ON a.group_id = e.group_id
      WHERE e.group_id = $1 AND e.kind IN ('AGENT_EXECUTE','ASSET_AGENT') AND e.denial_code = 'POSTCONDITION_MISMATCH'
        AND NOT EXISTS (SELECT 1 FROM agent_hold_reviews r WHERE r.execution_id = e.id)
      ORDER BY e.updated_at, e.id`, [groupId]);
  return rows.map((r) => ({
    executionId: r.id, at: r.updated_at.toISOString(), action: r.action ?? "UNKNOWN",
    // The older groups hold USDC only.
    asset: r.kind === "AGENT_EXECUTE" ? "USDC" : r.asset !== r.usdc ? "XLM" : r.usdc === REVIEWED_COINS.EURC.contract ? "EURC" : "USDC",
    expectedAtoms: r.expected, seenAtoms: r.observed?.vaultEffect ?? null, permissionUsed: r.observed?.nonceConsumed ?? null,
  }));
}

export const heldGroups = async (pool: Pool): Promise<string[]> => (await pool.query<{ group_id: string }>(
  `SELECT DISTINCT group_id FROM executions e WHERE kind IN ('AGENT_EXECUTE','ASSET_AGENT') AND denial_code = 'POSTCONDITION_MISMATCH'
     AND NOT EXISTS (SELECT 1 FROM agent_hold_reviews r WHERE r.execution_id = e.id) ORDER BY group_id`)).rows.map((r) => r.group_id);

export interface Lift {
  readonly groupId: string;
  /** The moves the operator was shown. The hold is lifted only if these are still exactly the ones holding it. */
  readonly executionIds: readonly string[];
  readonly operator: string;
  readonly reason: string;
}

export async function lift(pool: Pool, input: Lift): Promise<{ already: boolean; covered: readonly string[] }> {
  const { groupId } = input;
  const operator = input.operator.trim(), reason = input.reason.trim();
  if (!operator || operator.length > 80 || !reason || reason.length > 300 || /[\r\n]/.test(reason)) {
    throw new Refusal("REQUEST_INVALID", { field: "OPERATOR_OR_REASON" });
  }
  const ids = [...new Set(input.executionIds)].sort();
  if (!ids.length) throw new Refusal("REQUEST_INVALID", { field: "EXECUTIONS" });
  return withAdvisoryLock(pool, `sync-stellar:agent-hold:${groupId}`, () => withTransaction(pool, async (db) => {
    const open = await outstanding(db, groupId);
    const reviewed = (await db.query("SELECT 1 FROM agent_hold_reviews WHERE group_id = $1 AND execution_id = ANY($2)", [groupId, ids])).rowCount;
    if (reviewed === ids.length) return { already: true, covered: ids };
    const now = open.map((m) => m.executionId).sort();
    if (now.join() !== ids.join()) throw new Refusal("HOLD_CHANGED", { holding: now.join() || "nothing" });
    for (const mismatch of open) {
      await db.query("INSERT INTO agent_hold_reviews (execution_id, group_id, operator, reason, evidence) VALUES ($1,$2,$3,$4,$5)",
        [mismatch.executionId, groupId, operator, reason, JSON.stringify(mismatch)]);
    }
    const at = new Date().toISOString();
    await db.query("SELECT append_system_event($1, 'RISK_ALERT', $2::jsonb, $3)", [groupId,
      JSON.stringify({ text: `An operator lifted the hold on lending at ${at.slice(0, 16).replace("T", " ")} UTC. Reason: ${reason}`, reason, at }),
      `agent-hold-lifted:${ids[0]}`]);
    return { already: false, covered: ids };
  }));
}
