/** What the agent did, from the supervisor's trace. It planned; it never shows as having executed. */
import { usdc } from "../../lib/amount.ts";
import type { Status } from "../../lib/status.ts";
import { dateTime } from "../../lib/network.ts";
import { Notice, Ring, Section, StatusTag } from "../../ui/components.tsx";
import { Loaded, words } from "../../ui/strategies/parts.tsx";
import type { AgentRun, Resource } from "../../ui/strategies/types.ts";

const TASK: Record<AgentRun["tasks"][number]["status"], [Status, string]> = {
  RUNNING: ["submitted", "Running"], DONE: ["confirmed", "Done"], FAILED: ["failed", "Failed"],
  CANCELLED: ["pending", "Cancelled"], TIMED_OUT: ["failed", "Timed out"],
};
/** Reason codes of a HOLD in plain words; any other code is shown as its own words. */
const WHY: Record<string, string> = {
  MANDATE_PAUSED: "The mandate is paused",
  AGENT_REVOKED: "The agent's authority was revoked",
  MANDATE_EXPIRED: "The mandate has expired",
  AGENT_AUTHORITY_EXPIRED: "The agent's authority has expired",
  NO_LIVE_LEASE: "No current permission lets the agent supply",
  SNAPSHOT_EXPIRED: "The market data expired before a decision",
  STALE_ORACLE: "The price feed is out of date",
  MISSING_FEED: "A price feed is missing",
  ORACLE_DIVERGENCE: "The price feeds disagree",
  DEPEG_GUARD: "An asset has moved away from its peg",
  INVALID_PRICE: "A price was not valid",
  ORACLE_NOT_OK: "The price check did not pass",
  DEBT_UNPRICED: "The vault has a debt it cannot price",
  RATES_NOT_COMPARABLE: "The rates could not be compared",
  NO_RATE_AVAILABLE: "No rate was available",
  NO_POSITIVE_NET_RATE: "No rate was above zero after costs, so there was no better place for the money",
  NO_ELIGIBLE_POOL: "No pool with a positive rate is open and allowed",
  NO_IDLE_ABOVE_LIQUID_MINIMUM: "No idle cash above the liquid minimum",
  ACTION_LIMIT_REACHED: "The limit for one move is zero",
  AGENT_BUDGET_USED: "The agent's budget is used up",
  PERIOD_LIMIT_REACHED: "The spending limit for this period is used up",
  POOL_EXPOSURE_LIMIT_REACHED: "Each pool already holds as much as the mandate allows",
  SOURCE_UNAVAILABLE: "A source could not be read",
  POOL_UNVERIFIED: "A pool could not be checked",
  GROUP_QUARANTINED: "A move did not turn out as expected, so the agent lends nothing more for this group. Everyone can still leave with their share",
  MODEL_CHOSE_HOLD: "The model chose to do nothing and gave no checked reason",
};
const why = (code: string): string => WHY[code] ?? words(code);

const OUTCOME = { PLAN: "Proposed a move", HOLD: "Chose to do nothing", REFUSED: "Refused" } as const;

function Run({ run }: { run: AgentRun }) {
  const missing = run.capabilities.filter((c) => c.status !== "AVAILABLE");
  const { move } = run.outcome;
  return (
    <article aria-label={`Run ${run.taskId}`} className="strategy">
      <div className="row">
        {/* A plan and a hold are drawn dashed: neither did anything. */}
        <Ring status={run.outcome.kind === "REFUSED" ? "failed" : "pending"} />
        <span className="grow"><strong>{OUTCOME[run.outcome.kind]}</strong> <span className="muted">after {words(run.trigger).toLowerCase()}</span></span>
        {run.dataOrigin === "FIXTURE" && <span className="tag warn">Ran on example data</span>}
        {run.dataOrigin === "UNKNOWN" && <span className="tag warn">Data source not recorded</span>}
        <span className="tag">{run.planner ? `${run.planner.kind === "DETERMINISTIC_RULES" ? "Fixed rules" : "Model"}: ${run.planner.label}` : "No planner ran"}</span>
      </div>
      {run.at && <p className="pad muted"><time dateTime={run.at}>{dateTime(run.at)}</time></p>}
      {move && <p className="pad">{words(move.action)} {usdc(move.amount)} at <code>{move.pool}</code>. This is a plan. Check Activity for whether anything was sent.</p>}
      {run.outcome.reasons.length > 0 && <p className="pad muted">Reasons: {run.outcome.reasons.map(why).join("; ")}.</p>}
      {run.outcome.kind === "HOLD" && run.outcome.reasons.length === 0 && <p className="pad muted">No reason was recorded for this run.</p>}
      {missing.map((c) => (
        <div className="row" key={c.id}>
          <span className={`tag${c.required ? " warn" : ""}`}>{c.status === "UNAVAILABLE" ? "Unavailable" : "Degraded"}</span>
          <span className="grow">{c.id} <span className="muted">{c.required ? "required" : "optional"}{c.reasons.length ? `: ${c.reasons.map(words).join(", ")}` : ""}</span></span>
        </div>
      ))}
      <details>
        <summary>Steps and sources</summary>
        {run.tasks.map((t) => (
          <div className="row" key={t.taskId}>
            <StatusTag status={TASK[t.status][0]} label={TASK[t.status][1]} />
            <span className="grow">{words(t.role)} {t.reason && <span className="muted">{words(t.reason)}</span>}</span>
          </div>
        ))}
        {run.sources.map((s, i) => (
          <div className="row" key={i}>
            <span className="grow">{s.source} <span className="muted">{words(s.sourceClass)}</span></span>
            {s.origin === "FIXTURE" && <span className="tag warn">Example data</span>}
            <span className="tag">{s.trust === "UNTRUSTED_TEXT" ? "Untrusted text" : "Checked read"}</span>
          </div>
        ))}
      </details>
    </article>
  );
}

export function AgentActivity({ resource, onRetry }: { resource: Resource<AgentRun[]>; onRetry?: () => void }) {
  return (
    <Section title="What the agent did">
      <Loaded resource={resource} what="Agent activity" onRetry={onRetry}>
        {(runs) => runs.length === 0
          ? <p className="pad muted">The agent has not run for this group.</p>
          : <>
              {runs.some((r) => r.capabilities.some((c) => c.required && c.status === "UNAVAILABLE")) && (
                <Notice tone="warn">A required source was unavailable in at least one run.</Notice>
              )}
              {runs.map((r) => <Run key={r.taskId} run={r} />)}
            </>}
      </Loaded>
    </Section>
  );
}
