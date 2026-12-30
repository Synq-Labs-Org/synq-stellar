// LOCAL_UNIT fixture data and test-only model fakes. Addresses and hashes are synthetic and never live.
import type * as k from "@sync-stellar/kernel";
import * as a from "../src/index.ts";

export const hex = (c: string) => c.repeat(64);
export const addr = (c: string) => `C${c.repeat(55)}`;
export const NET = hex("1");
export const VAULT = addr("V");
export const ASSET = addr("U");
export const POOL = addr("P");
export const OTHER_POOL = addr("Q");
export const AGENT = `G${"A".repeat(55)}`;
export const WASM = hex("2");
export const NOW: k.Now = { time: 1_000n, ledger: 500 };

export const facts = () => ({
  mandate: {
    hash: hex("3"), epoch: 1, paused: false, agentRevoked: false,
    params: {
      version: 1, groupId: hex("4"), networkId: NET, vault: VAULT, authority: addr("H"), asset: ASSET, members: [],
      pools: [
        { pool: POOL, wasmHash: WASM, maxExposureBps: 8_000 }, { pool: OTHER_POOL, wasmHash: WASM, maxExposureBps: 8_000 },
      ],
      debt: null, minLiquidBps: 1_000, maxAction: 100n, maxPeriodSpend: 100n, periodSecs: 86_400n, agentBudget: 100n,
      agent: AGENT, agentExpiresAt: 5_000n, oracleMaxAge: 120n, oracleMaxDevBps: 200, approvalDeadline: 500n,
      expiresAt: 9_000n, termsHash: hex("5"),
    },
  },
  vault: {
    networkId: NET, vault: VAULT, idle: 1_000n, positions: [], debt: 0n, healthBps: null, pendingExitClaims: 0n,
    periodSpent: 0n, usedNonces: [] as string[], outstanding: [],
  },
  lease: [{
    id: 1n, parent: null, depth: 0, holder: AGENT, mandateHash: hex("3"), epoch: 1, actions: 63, pools: [POOL, OTHER_POOL],
    maxAction: 60n, budget: 100n, reserved: 0n, spent: 0n, expiresAt: 4_000n, revoked: false,
  }],
  market: {
    snapshot: {
      hash: hex("6"), networkId: NET, ledgerFrom: 498, ledgerTo: 500, expiresAt: 2_000n,
      oracle: { code: "OK" as const, maxAge: 120n, maxDevBps: 200, oldestFeedTime: 950n },
      pools: [{ pool: POOL, wasmHash: WASM, open: true }, { pool: OTHER_POOL, wasmHash: WASM, open: true }],
    },
    rates: [
      { pool: POOL, quote: apy("fixture-rate-p", 50n) },
      { pool: OTHER_POOL, quote: apy("fixture-rate-q", 30n) },
    ],
  },
  messages: [{ seq: "1", actor: "fixture-member", text: "Please keep it safe." }],
}) satisfies a.FactsInput;

function apy(id: string, permille: bigint) {
  return {
    id, type: "APY" as const, rateWad: permille * 10n ** 15n, basisSecs: 31_536_000n,
    fees: { entryBps: 0, exitBps: 0, performanceBps: 0 },
  };
}

export const source = (value: unknown = facts()): a.FactSource => ({ read: async () => value as a.FactsInput });

export const task = (over: Partial<a.Task> = {}): a.Task => ({
  taskId: "task-1", goal: "Put idle cash to work within the mandate.", holdingSecs: "2592000", planTtlSecs: "300",
  now: { time: "1000", ledger: 500 }, ...over,
});

export const budget = (over: Partial<a.Budget> = {}): a.Budget => ({ ...a.DEFAULT_BUDGET, ...over });

/** A test-only stand-in for a model provider. `script` returns the turn as an object or as raw text. */
export function fakeModel(script: (request: a.ModelRequest, signal: AbortSignal) => unknown, tokens = 0): a.PlannerModel {
  return {
    id: "test-fake", kind: "MODEL_PROVIDER", label: "TEST FAKE",
    async next(request, signal) {
      const out = await script(request, signal);
      return { text: typeof out === "string" ? out : JSON.stringify(out), tokens };
    },
  };
}

export const tool = (name: string, input: Record<string, unknown> = {}) => ({ type: "tool", tool: name, input });
export const holdTurn = { type: "propose", intent: { action: "HOLD" }, summary: "hold", missingFacts: [] };
export const supplyTurn = (over: Record<string, unknown> = {}) => ({
  type: "propose", intent: { action: "SUPPLY", pool: POOL, amount: "60", minEffect: "59", ...over }, summary: "s",
  missingFacts: [],
});
export const report = { type: "report", summary: "done" };
export const child = (over: Partial<a.Budget> = {}, tools = ["read_market"]) => ({
  goal: "research", tools,
  budget: budget({ maxSteps: 2, maxToolCalls: 1, maxTokens: 20_000, maxDepth: 0, maxConcurrency: 1, ...over }),
});
