/** Proposed moves on their own, under Decisions. The same part the Strategies section shows. */
import { api } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import { shownProposal } from "./strategies/GroupStrategies.tsx";
import { ProposedMove } from "./strategies/ProposedMove.tsx";

export function Moves({ groupId, revision }: { groupId: string; revision: string }) {
  const proposal = useResource(`proposal:${groupId}`, (signal) => api("proposal", { params: { id: groupId }, signal }), 30_000, revision);
  return <ProposedMove resource={shownProposal(proposal)} onRetry={proposal.reload} />;
}
