/** Made-up data for tests and screenshots only. Nothing here is imported by the app, and it is always marked FIXTURE. */
import type { AgentRun, Holdings, Proposal, Research, Resource, Schedule } from "../../src/ui/strategies/types.ts";

export const NOW = 1_797_980_000;
export const contract = (c: string): string => `C${c.repeat(55)}`;
export const ready = <T>(data: T): Resource<T> => ({ state: "ready", origin: "FIXTURE", readAt: NOW, data });

export const holdings: Holdings = {
  idleAtoms: "250000000",
  holdings: [
    { id: "pt", name: "Spectra principal token", contract: contract("A"), kind: "FIXED", valueAtoms: "1000000000", rateBps: 640, maturity: NOW + 90 * 86_400,
      fees: [{ label: "Entry", bps: 30 }], exitNowAtoms: "400000000", exitNote: "Before maturity it sells at the market price.",
      receipt: { symbol: "PT-USDC", decimals: 7 }, developerLiquidity: true },
    { id: "dfx", name: "DeFindex vault", contract: contract("B"), kind: "VARIABLE", valueAtoms: "500000000", rateBps: 410, maturity: null,
      fees: null, exitNowAtoms: null, exitNote: "Exits when the vault has cash.", receipt: { symbol: "dfUSDC", decimals: 7 }, developerLiquidity: false },
  ],
  shared: [{ name: "Blend USDC pool", valueAtoms: "1500000000", through: ["Spectra principal token", "DeFindex vault"] }],
  unknownExposureAtoms: "0",
};

export const unpriced: Holdings = {
  ...holdings,
  holdings: holdings.holdings.map((h) => (h.id === "pt" ? { ...h, valueAtoms: null, exitNowAtoms: null, priceProblem: "The price is out of date." } : h)),
};

const outlook = { fixedYieldAtoms: "15000000", variableYieldAtoms: "5000000", costAtoms: "0", idleAtoms: "250000000", stress: [{ scenario: "RATE_HALVES", lossAtoms: "2500000", breaches: [] }] };
export const proposal: Proposal = {
  horizonDays: 90,
  moves: [{ action: "ENTER", strategy: "Spectra principal token", amountAtoms: "100000000", developerLiquidity: true }],
  nothing: outlook,
  proposed: { ...outlook, fixedYieldAtoms: "16500000", costAtoms: "300000", idleAtoms: "150000000", stress: [{ scenario: "RATE_HALVES", lossAtoms: "2500000", breaches: ["LIQUID_RESERVE"] }] },
  reasons: ["HIGHER_NET_YIELD"],
};

export const schedules: Schedule[] = [{
  id: "s1", token: { symbol: "XLM", decimals: 7 }, amountPerSlotAtoms: "50000000", budgetAtoms: "500000000", spentAtoms: "100000000", periodSecs: 86_400,
  slots: 10, status: "ACTIVE", reason: null, nextOpensAt: NOW + 3600, developerLiquidity: true,
  history: [
    { slot: 0, state: "FILLED", receivedAtoms: "210000000", reason: null, txHash: "ab".repeat(32) },
    { slot: 1, state: "CLAIMED", receivedAtoms: null, reason: null, txHash: null },
    { slot: 2, state: "SKIPPED", receivedAtoms: null, reason: "PRICE_IMPACT", txHash: null },
  ],
}];

export const research: Research = {
  perCallAtoms: "1000000", perPeriodAtoms: "5000000", totalAtoms: "20000000", spentAtoms: "2000000", heldAtoms: "1000000",
  receipts: [
    { requestKey: "r1", service: "Rate snapshot", developerRun: true, state: "SETTLED", amountAtoms: "1000000", delivery: "ACCEPTED", quarantineReason: null, txHash: "cd".repeat(32) },
    { requestKey: "r2", service: "Rate snapshot", developerRun: true, state: "SETTLED", amountAtoms: "1000000", delivery: "QUARANTINED", quarantineReason: "FREE_TEXT", txHash: null },
    { requestKey: "r3", service: "Rate snapshot", developerRun: true, state: "UNCERTAIN", amountAtoms: "1000000", delivery: "NONE", quarantineReason: null, txHash: null },
  ],
};

export const runs: AgentRun[] = [{
  taskId: "run-1", trigger: "SCHEDULED_REVIEW", dataOrigin: "FIXTURE", planner: { label: "rules 1", kind: "DETERMINISTIC_RULES" },
  tasks: [{ taskId: "run-1", role: "SUPERVISOR", status: "DONE", reason: null }, { taskId: "run-1.1", role: "RESEARCH", status: "TIMED_OUT", reason: "TIME_LIMIT" }],
  sources: [{ source: "blend-pool", sourceClass: "CHAIN", trust: "TYPED_READ", origin: "FIXTURE" }, { source: "chat", sourceClass: "MEMBER_CHAT", trust: "UNTRUSTED_TEXT", origin: "FIXTURE" }],
  capabilities: [{ id: "paid-research", required: false, status: "UNAVAILABLE", reasons: ["NOT_CONFIGURED"] }],
  outcome: { kind: "PLAN", reasons: [], move: { action: "ENTER", pool: contract("A"), amount: "100000000" } },
}];

export const all = {
  holdings: ready(holdings), proposal: ready<Proposal | null>(proposal), schedules: ready(schedules), research: ready(research), runs: ready(runs),
};
