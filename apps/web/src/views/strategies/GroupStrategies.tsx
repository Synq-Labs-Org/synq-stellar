/** The strategy screens for one group, filled from the routes the server has. The rest say they are unavailable. */
import { useState } from "react";
import type { AgentRun as ServerRun, Proposal as ServerProposal } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { useNow, useResource, type Resource as Read } from "../../lib/hooks.ts";
import { codeOf, explain } from "../../lib/messages.ts";
import type { AgentRun, Proposal, Resource } from "../../ui/strategies/types.ts";
import { InKindExit } from "./InKindExit.tsx";
import { Strategies } from "./Strategies.tsx";
import { recurringControls, schedulesOf } from "./RecurringSetup.tsx";

/** Refusals that mean there is nothing to show, not that reading failed. */
const ABSENT = new Set(["CAPABILITY_UNAVAILABLE", "NOT_DEPLOYED", "MEMBER_ACCOUNT_MISSING"]);

function shown<T, U>(read: Read<T>, pick: (data: T) => U): Resource<U> {
  if (read.data !== null) return { state: "ready", origin: "SERVER", readAt: null, data: pick(read.data) };
  if (read.error === null) return { state: "loading" };
  const code = codeOf(read.error);
  return read.error instanceof ApiFailure && ABSENT.has(code)
    ? { state: "unavailable", reason: explain(code) }
    : { state: "error", message: explain(code) };
}

/** Data from a fixture or a local chain is announced as example data. */
const labelled = <T,>(resource: Resource<T>, evidence: string | null | undefined): Resource<T> =>
  resource.state === "ready" && evidence?.startsWith("LOCAL") ? { ...resource, origin: "FIXTURE" } : resource;

/** This server's purchases are its own testnet records, so their transaction hashes link to the explorer. */
const testnet = <T,>(resource: Resource<T>): Resource<T> => (resource.state === "ready" ? { ...resource, origin: "TESTNET" } : resource);

const proposed = ({ moves, reasons, state }: ServerProposal): Proposal => ({ moves, reasons, queued: state });

const PLANNERS = new Set(["DETERMINISTIC_RULES", "MODEL_PROVIDER"]);

/** The stored supervisor trace is read part by part: whatever is missing is left out, never filled in. */
/** The open proposal as a screen shows it, labelled by the class of the data it was made from. */
export const shownProposal = (read: Read<{ proposal: ServerProposal | null }>): Resource<Proposal | null> =>
  labelled(shown(read, (p) => (p.proposal ? proposed(p.proposal) : null)), read.data?.proposal?.evidence);

export function activity(run: ServerRun): AgentRun {
  const trace = (run.record ?? {}) as Partial<AgentRun>;
  // The server's verdict comes after the trace, so it decides what is shown as proposed.
  const kind = run.verdict === "ALLOW" ? "PLAN" : run.verdict === "HOLD" ? "HOLD" : "REFUSED";
  const move = trace.outcome?.move;
  return {
    taskId: run.runId, at: run.createdAt, trigger: trace.trigger ?? "MEMBER_REQUEST",
    dataOrigin: run.evidence === null ? "UNKNOWN" : run.evidence.startsWith("LOCAL") ? "FIXTURE" : "LIVE",
    planner: trace.planner && PLANNERS.has(trace.planner.kind) ? { label: run.planner, kind: trace.planner.kind } : null,
    tasks: trace.tasks ?? [], sources: trace.sources ?? [], capabilities: trace.capabilities ?? [],
    outcome: { kind, reasons: run.reasons, move: kind === "PLAN" && move ? move : null },
  };
}

export function GroupStrategies({ groupId, me, revision }: { groupId: string; me: string; revision: string }) {
  const market = useResource(`rates:${groupId}`, (signal) => api("market", { params: { id: groupId }, signal }), 30_000);
  const runs = useResource(`runs:${groupId}`, (signal) => api("agentRuns", { params: { id: groupId }, signal }), undefined, revision);
  const holdings = useResource(`strategies:${groupId}`, (signal) => api("strategies", { params: { id: groupId }, signal }), 30_000, revision);
  const proposal = useResource(`proposal:${groupId}`, (signal) => api("proposal", { params: { id: groupId }, signal }), 30_000, revision);
  const recurring = useResource(`recurring:${groupId}`, (signal) => api("recurringBuys", { params: { id: groupId }, signal }), 15_000);
  const now = useNow(60_000);
  const [leaving, setLeaving] = useState(false);
  if (leaving) return <InKindExit groupId={groupId} onClose={() => { setLeaving(false); holdings.reload(); }} />;
  return (
    <div className="strategies">
    <Strategies groupId={groupId} now={Math.floor(now / 1000)} rates={shown(market, (m) => m.rates)} runs={shown(runs, (r) => r.runs.map(activity))}
      holdings={labelled(shown(holdings, (h) => h), holdings.data?.evidence)}
      proposal={shownProposal(proposal)}
      schedules={testnet(shown(recurring, schedulesOf))}
      recurring={recurring.data ? recurringControls({ groupId, me, list: recurring.data, onChange: recurring.reload }) : undefined}
      onLeaveInKind={() => setLeaving(true)}
      onRetry={() => { market.reload(); runs.reload(); holdings.reload(); proposal.reload(); recurring.reload(); }} />
    </div>
  );
}
