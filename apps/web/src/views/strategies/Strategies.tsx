/**
 * The strategy screens together. Every part is optional: with no server route for it, it says it is unavailable.
 * The server has GET /v1/groups/:id/market (rates), /agent/runs, /strategies (Holdings), /proposal and /recurring-buys. It does
 * not have yet:
 *   GET  /v1/groups/:id/research     Research
 */
import type { Market } from "@sync-stellar/schemas";
import type { AgentRun, Holdings as HoldingsData, Proposal, Research as ResearchData, Resource, Schedule } from "../../ui/strategies/types.ts";
import { AgentActivity } from "./AgentActivity.tsx";
import { Columns } from "../../ui/components.tsx";
import { Holdings, LeaveInKind } from "./Holdings.tsx";
import { ProposedMove } from "./ProposedMove.tsx";
import { Rates } from "./Rates.tsx";
import { RecurringBuys, type RecurringControls } from "./RecurringBuys.tsx";
import { Research } from "./Research.tsx";
import "../../styles/strategies.css";

export interface StrategiesProps {
  now: number;
  groupId?: string;
  rates?: Resource<Market["rates"]>;
  holdings?: Resource<HoldingsData>;
  proposal?: Resource<Proposal | null>;
  schedules?: Resource<Schedule[]>;
  recurring?: RecurringControls | undefined;
  research?: Resource<ResearchData>;
  runs?: Resource<AgentRun[]>;
  onRetry?: () => void;
  onLeaveInKind?: () => void;
}

const ABSENT = { state: "unavailable", reason: "This server does not provide it yet." } as const;

export function Strategies({ now, groupId = "", rates = ABSENT, holdings = ABSENT, proposal = ABSENT, schedules = ABSENT, research = ABSENT, runs = ABSENT, recurring, onRetry, onLeaveInKind }: StrategiesProps) {
  const retry = onRetry ? { onRetry } : {};
  const leave = onLeaveInKind ? { onLeaveInKind } : {};
  // One column on a phone, in this order.
  return (
    <Columns
      main={<>
        <Holdings groupId={groupId} resource={holdings} now={now} inKind={false} {...retry} {...leave} />
        <ProposedMove resource={proposal} {...retry} />
        <AgentActivity resource={runs} {...retry} />
      </>}
      side={<>
        <RecurringBuys resource={schedules} {...retry} {...(recurring ? { controls: recurring } : {})} />
        <Rates resource={rates} {...retry} />
        <LeaveInKind resource={holdings} {...leave} />
        <Research resource={research} {...retry} />
      </>}
    />
  );
}
