// LOCAL_UNIT fixture data. Addresses and hashes are synthetic and never live.
import * as k from "../src/index.ts";

export const hex = (c: string) => c.repeat(64);
export const addr = (c: string) => `C${c.repeat(55)}`;
export const NET = hex("1");
export const VAULT = addr("V");
export const ASSET = addr("U");
export const DEBT_ASSET = addr("X");
export const POOL = addr("P");
export const OTHER_POOL = addr("Q");
export const AGENT = `G${"A".repeat(55)}`;
export const WASM = hex("2");
export const NOW: k.Now = { time: 1_000n, ledger: 500 };

export function mandate(over: Partial<k.MandateParams> = {}): k.ActiveMandate {
  return {
    hash: hex("3"), epoch: 1, paused: false, agentRevoked: false,
    params: {
      version: 1, groupId: hex("4"), networkId: NET, vault: VAULT, authority: addr("H"), asset: ASSET, members: [],
      pools: [{ pool: POOL, wasmHash: WASM, maxExposureBps: 8_000 }], debt: null, minLiquidBps: 1_000,
      maxAction: 100n, maxPeriodSpend: 100n, periodSecs: 86_400n, agentBudget: 100n, agent: AGENT,
      agentExpiresAt: 5_000n, oracleMaxAge: 120n, oracleMaxDevBps: 200, approvalDeadline: 500n, expiresAt: 9_000n,
      termsHash: hex("5"), ...over,
    },
  };
}

export const rootLease = (over: Partial<k.Lease> = {}): k.Lease => ({
  id: 1n, parent: null, depth: 0, holder: AGENT, mandateHash: hex("3"), epoch: 1, actions: 63, pools: [POOL],
  maxAction: 100n, budget: 100n, reserved: 0n, spent: 0n, expiresAt: 4_000n, revoked: false, ...over,
});

export const vaultState = (over: Partial<k.VaultState> = {}): k.VaultState => ({
  networkId: NET, vault: VAULT, idle: 1_000n, positions: [], debt: 0n, healthBps: null, pendingExitClaims: 0n,
  periodSpent: 0n, usedNonces: [], outstanding: [], ...over,
});

export const snapshot = (over: Partial<k.DecisionSnapshot> = {}): k.DecisionSnapshot => ({
  hash: hex("6"), networkId: NET, ledgerFrom: 498, ledgerTo: 500, expiresAt: 2_000n,
  oracle: { code: "OK", maxAge: 120n, maxDevBps: 200, oldestFeedTime: 950n },
  pools: [{ pool: POOL, wasmHash: WASM, open: true }], ...over,
});

export const supply = (over: Partial<k.MovePlan> = {}): k.MovePlan => ({
  schemaVersion: 1, action: "SUPPLY", networkId: NET, vault: VAULT, mandateHash: hex("3"), epoch: 1,
  snapshotHash: hex("6"), deadline: 1_500n, agent: AGENT, leaseId: 1n, pool: POOL, asset: ASSET, amount: 60n,
  minEffect: 59n, nonce: hex("7"), ...over,
});

export const reasons = (d: k.Decision): readonly k.DenyReason[] => (d.verdict === "DENY" ? d.reasons : []);
