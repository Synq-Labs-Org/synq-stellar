/** LOCAL_UNIT stand-in for the funding service: an in-memory row that each step moves forward. Never live. */
import type { Deposit, Flag, Progress, State } from "@sync-stellar/funding";
import type { FundingSteps } from "../src/funding-step.ts";

export function fixtureFunding(route: "NATIVE" | "REFERENCED" | "CCTP", over: { state?: State; flags?: Flag[]; progress?: Progress; stuck?: boolean } = {}) {
  let deposit = {
    intent: { id: "id", route, receiver: route === "NATIVE" ? null : "CFIXTURE", expiresAt: 2000 },
    state: over.state ?? "CREATED", flags: over.flags ?? [], progress: over.progress ?? {}, credit: null,
  } as unknown as Deposit;
  const calls: string[] = [];
  const credit = () => {
    if (!over.stuck) deposit = { ...deposit, state: "CREDITED", credit: { txHash: "FIXTURE", atoms: 1n, shares: 1n, ledger: 1 } };
  };
  const step = (name: string, then?: () => void) => async () => { calls.push(name); then?.(); return deposit; };
  const funding: FundingSteps = {
    store: { get: async () => deposit },
    markReady: step("markReady", () => { deposit = { ...deposit, state: "READY" }; }),
    confirmSource: step("confirmSource"),
    pollAttestation: async () => { calls.push("pollAttestation"); return { deposit }; },
    relayMint: step("relayMint"),
    finalize: step("finalize", credit),
    confirmCredit: step("confirmCredit", credit),
    recover: step("recover"),
    depositedOnChain: async () => false,
  };
  return { funding, calls, row: () => deposit };
}
