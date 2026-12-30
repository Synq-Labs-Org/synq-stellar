/**
 * The working default. Fixed rules, not an AI model: supply the best-ranked allowed pool, or enter the best-ranked
 * allowed venue, with the largest amount every limit permits, otherwise HOLD. It never reads chat, never withdraws,
 * exits, borrows or rebalances. The kernel re-checks all
 * of it; these rules only avoid proposing what would obviously be refused.
 */
import { ACTION } from "@sync-stellar/kernel";
import type { Facts } from "./facts.ts";
import { FactsSchema } from "./facts.ts";
import { estimateTokens } from "./budget.ts";
import type { HOLD_REASONS, Intent, ModelRequest, ModelTurn, PlannerModel } from "./model.ts";

export const RULES_PLANNER_LABEL = "Deterministic rules-based planner (not an AI model)";

/** The lowest position gain accepted per unit supplied. */
const MIN_EFFECT_BPS = 9_950n;
const BPS = 10_000n;
const READS = ["read_mandate", "read_vault", "read_lease", "read_market"] as const;

interface Choice { readonly intent: Intent; readonly summary: string }
const hold = (why: string, ...reasons: (typeof HOLD_REASONS)[number][]): Choice =>
  ({ intent: { action: "HOLD", reasons }, summary: `HOLD: ${why}.` });

function choose(request: ModelRequest, ranked: readonly { pool: string; netWad: string }[]): Choice {
  const output = (tool: string): unknown => request.transcript.find((e) => e.tool === tool)?.output;
  const facts: Pick<Facts, "mandate" | "vault" | "lease" | "market"> = {
    mandate: FactsSchema.shape.mandate.parse(output("read_mandate")),
    vault: FactsSchema.shape.vault.parse(output("read_vault")),
    lease: FactsSchema.shape.lease.parse(output("read_lease")),
    market: FactsSchema.shape.market.parse(output("read_market")),
  };
  const { mandate, vault, market } = facts;
  const p = mandate.params;
  const now = BigInt(request.now);
  const lease = facts.lease[0];
  const { snapshot } = market;

  if (mandate.paused) return hold("the mandate is paused", "MANDATE_PAUSED");
  if (mandate.agentRevoked) return hold("the agent is revoked", "AGENT_REVOKED");
  if (now >= p.expiresAt) return hold("the mandate has expired", "MANDATE_EXPIRED");
  if (now >= p.agentExpiresAt) return hold("the agent authority has expired", "AGENT_AUTHORITY_EXPIRED");
  if (!lease || lease.revoked || now >= lease.expiresAt || (lease.actions & (ACTION.SUPPLY | ACTION.ENTER)) === 0) {
    return hold("no live lease permits supplying", "NO_LIVE_LEASE");
  }
  if (now >= snapshot.expiresAt) return hold("the snapshot has expired", "SNAPSHOT_EXPIRED");
  const { code, oldestFeedTime } = snapshot.oracle;
  if (code !== "OK" || oldestFeedTime === null || now - oldestFeedTime > p.oracleMaxAge) {
    const guard = code === "OK" ? "STALE_ORACLE" : code;
    return hold(`oracle guard is ${guard}`, guard);
  }
  if (vault.debt > 0n && p.debt?.asset !== p.asset) return hold("debt in another asset leaves NAV unpriced", "DEBT_UNPRICED");

  const sum = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n);
  const least = (values: readonly bigint[]): bigint => values.reduce((a, b) => (b < a ? b : a));
  const committed = sum(vault.outstanding.map((o) => o.amount));
  const nav = vault.idle + sum(vault.positions.map((x) => x.value)) - vault.debt;
  const floor = (nav * BigInt(p.minLiquidBps) + BPS - 1n) / BPS;
  const onLease = sum(vault.outstanding.filter((o) => o.leaseId === lease.id).map((o) => o.amount));
  const limits = [
    ["ACTION_LIMIT_REACHED", least([p.maxAction, lease.maxAction])],
    ["AGENT_BUDGET_USED", lease.budget - lease.spent - lease.reserved - onLease],
    ["PERIOD_LIMIT_REACHED", p.maxPeriodSpend - vault.periodSpent - committed],
    ["NO_IDLE_ABOVE_LIQUID_MINIMUM", vault.idle - committed - floor - vault.pendingExitClaims],
  ] as const;
  const headroom = least(limits.map(([, left]) => left));

  let positive = false;
  for (const candidate of ranked) {
    if (BigInt(candidate.netWad) <= 0n) continue;
    const { pool } = candidate;
    const rule = p.pools.find((r) => r.pool === pool);
    const seen = snapshot.pools.filter((s) => s.pool === pool);
    if (!rule || !lease.pools.includes(pool) || seen.length === 0 || seen.some((s) => s.wasmHash !== rule.wasmHash)) continue;
    const venue = seen.some((s) => s.kind === "VENUE");
    if (venue && seen.some((s) => s.kind !== "VENUE")) continue;
    if (seen.some((s) => (venue ? s.open === false : s.open !== true))) continue;
    const action = venue ? "ENTER" : "SUPPLY";
    if ((lease.actions & ACTION[action]) === 0) continue;
    positive = true;
    const inPool = sum(vault.positions.filter((x) => x.pool === pool).map((x) => x.value))
      + sum(vault.outstanding.filter((o) => o.pool === pool).map((o) => o.amount));
    const amount = least([headroom, (nav * BigInt(rule.maxExposureBps)) / BPS - inPool]);
    if (amount <= 0n) continue;

    // For a venue, the mandate's deviation bound is the floor the vault and the kernel both enforce.
    const keep = BPS - (BigInt(p.oracleMaxDevBps) < BPS ? BigInt(p.oracleMaxDevBps) : BPS);
    const minEffect = venue ? (amount * keep + BPS - 1n) / BPS : (amount * MIN_EFFECT_BPS) / BPS;
    return {
      intent: { action, pool, amount: amount.toString(), minEffect: (minEffect > 0n ? minEffect : 1n).toString() },
      summary: `${action} ${amount} atoms ${venue ? "into the best-ranked allowed venue" : "to the best-ranked allowed pool"}.`,
    };
  }
  if (!positive) {
    const why = !ranked.length ? "NO_RATE_AVAILABLE" : ranked.some((r) => BigInt(r.netWad) > 0n) ? "NO_ELIGIBLE_POOL" : "NO_POSITIVE_NET_RATE";
    return hold("no allowed pool has a positive net return", why);
  }
  const spent = limits.filter(([, left]) => left <= 0n).map(([reason]) => reason);
  return hold("no budget, liquidity or exposure headroom", ...(spent.length ? spent : ["POOL_EXPOSURE_LIMIT_REACHED" as const]));
}

function turn(request: ModelRequest): ModelTurn {
  const done = new Set(request.transcript.map((e) => e.tool));
  const missing = READS.find((tool) => !done.has(tool));
  if (missing) return { type: "tool", tool: missing, input: {} };
  const comparison = request.transcript.find((e) => e.tool === "compare_rates");
  if (!comparison) return { type: "tool", tool: "compare_rates", input: { holdingSecs: request.holdingSecs } };
  if (request.role === "CHILD") return { type: "report", summary: "Rules planner does no separate research." };
  const { ranked, refusal } = comparison.output as { ranked: { pool: string; netWad: string }[]; refusal: string | null };
  const choice = refusal === null ? choose(request, ranked) : hold(`rates cannot be compared (${refusal})`, "RATES_NOT_COMPARABLE");
  return { type: "propose", ...choice, summary: `[rules-based, not a model] ${choice.summary}`, missingFacts: [] };
}

export const rulesPlanner: PlannerModel = Object.freeze({
  id: "rules-v3", kind: "DETERMINISTIC_RULES" as const, label: RULES_PLANNER_LABEL,
  next: (request: ModelRequest) => {
    const text = JSON.stringify(turn(request));
    return Promise.resolve({ text, tokens: estimateTokens(text) });
  },
});
