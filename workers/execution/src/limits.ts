/** What the agent's own transactions may cost in a UTC day. Its source account pays, so they are bounded like sponsored ones. */
import type { Reservation } from "@sync-stellar/chain-stellar";

export interface AgentLimits {
  readonly perGroup: { maxStroops: bigint; maxOperations: number };
  readonly global: { maxStroops: bigint; maxOperations: number };
}

export const DEFAULT_AGENT_LIMITS: AgentLimits = {
  perGroup: { maxStroops: 200_000_000n, maxOperations: 100 },
  global: { maxStroops: 2_000_000_000n, maxOperations: 1000 },
};

export const agentReservation = (groupId: string, limits: AgentLimits = DEFAULT_AGENT_LIMITS) => (feeStroops: bigint): Reservation => ({
  feeStroops,
  scopes: [{ kind: "ACCOUNT", id: `agent:${groupId}`, ...limits.perGroup }, { kind: "GLOBAL", id: "agent", ...limits.global }],
});
