// LOCAL_UNIT synthetic fixtures for the asset-vault kernel rules. Not chain evidence, not real addresses.
import { evaluateAssetAction as evaluateWith } from "../src/index.ts";
import type * as k from "../src/index.ts";
import { encodeAssetParams, type AssetMandateParams } from "../../mandate/src/index.ts";
import {
  AGENT, AUTHORITY, DAY, LIMIT, MEMBERS, NOW, PAYEE, POOL_A, POOL_B, USDC, VAULT, XLM, ZERO_TERMS,
  baseParams, bytes32, mixedParams, poolRule, xlmParams,
} from "../../mandate/test/asset-helpers.ts";

export const UNIT = 10_000_000n;
export const RATE = 1_000_000_000_000n;
export { AGENT, AUTHORITY, DAY, LIMIT, MEMBERS, NOW, PAYEE, POOL_A, POOL_B, USDC, VAULT, XLM, ZERO_TERMS, bytes32 };

/** A ticket names its asset by token contract: `TOKEN[index]`. */
export const TOKEN = [USDC, XLM] as const;

export type Mode = "USDC_ONLY" | "XLM_ONLY" | "MIXED";
export const TERMS: Record<Mode, AssetMandateParams> = {
  USDC_ONLY: baseParams(),
  XLM_ONLY: xlmParams(),
  MIXED: mixedParams(),
};
export const HASHES: Record<Mode, string> = {
  USDC_ONLY: encodeAssetParams(TERMS.USDC_ONLY).hash,
  XLM_ONLY: encodeAssetParams(TERMS.XLM_ONLY).hash,
  MIXED: encodeAssetParams(TERMS.MIXED).hash,
};
export const WASM: Record<Mode, Record<string, string>> = {
  USDC_ONLY: { [`${POOL_A}/0`]: poolRule(POOL_A, 0).wasmHash },
  XLM_ONLY: { [`${POOL_A}/1`]: poolRule(POOL_A, 1).wasmHash },
  MIXED: {
    [`${POOL_A}/0`]: poolRule(POOL_A, 0).wasmHash,
    [`${POOL_A}/1`]: poolRule(POOL_A, 1).wasmHash,
    [`${POOL_B}/0`]: poolRule(POOL_B, 0).wasmHash,
  },
};

export function mandate(mode: Mode = "USDC_ONLY", over: Partial<k.AssetMandate> = {}): k.AssetMandate {
  return { params: TERMS[mode], hash: HASHES[mode], epoch: 1, paused: false, agentRevoked: false, ...over };
}

export function position(mode: Mode, pool: string, asset: 0 | 1, over: Partial<k.AssetPositionSnapshot> = {}): k.AssetPositionSnapshot {
  return {
    pool, asset, wasmHash: WASM[mode][`${pool}/${asset}`] ?? bytes32(90 + asset),
    bTokens: 100n * UNIT, rate: RATE, liquidity: 1_000_000n * UNIT, ...over,
  };
}

export function snapshot(mode: Mode = "USDC_ONLY", over: Partial<k.AssetVaultSnapshot> = {}): k.AssetVaultSnapshot {
  const positions = mode === "MIXED"
    ? [position(mode, POOL_A, 0), position(mode, POOL_A, 1), position(mode, POOL_B, 0)]
    : mode === "XLM_ONLY" ? [position(mode, POOL_A, 1)] : [position(mode, POOL_A, 0)];
  const zeroWindow = { start: 0n, used: 0n };
  return {
    networkId: bytes32(2), vault: VAULT, mode,
    free: [1_000n * UNIT, 1_000n * UNIT], earmarked: [0n, 0n],
    positions, totalShares: 1_000n * UNIT, lockedShares: 0n,
    agentSpent: [0n, 0n], agentWindow: [zeroWindow, zeroWindow], expenseWindow: [zeroWindow, zeroWindow],
    holders: [MEMBERS[0], MEMBERS[1]], approvedHolders: [MEMBERS[0], MEMBERS[1]],
    usedNonces: [], ...over,
  };
}

export function action(
  mode: Mode, kind: k.AssetActionName = "SUPPLY", over: Partial<k.AssetActionPlan> = {},
): k.AssetActionPlan {
  const asset = mode === "XLM_ONLY" ? 1 : 0;
  const amount = over.amount ?? (kind === "EXPENSE" ? 10n * UNIT : 60n * UNIT);
  return {
    schemaVersion: 1, action: kind, networkId: bytes32(2), vault: VAULT, mandateHash: HASHES[mode], epoch: 1,
    agent: AGENT, asset: TOKEN[asset], pool: kind === "EXPENSE" ? PAYEE : POOL_A,
    amount, minEffect: kind === "WITHDRAW" ? amount : 0n, nonce: bytes32(77),
    deadline: NOW + 3_600n, ...over,
  };
}

export const evaluate = (
  mode: Mode, plan: unknown, over: { mandate?: unknown; snapshot?: unknown; now?: bigint } = {},
): k.AssetDecision => evaluateWith(
  plan,
  over.mandate !== undefined ? over.mandate : mandate(mode),
  over.snapshot !== undefined ? over.snapshot : snapshot(mode),
  over.now ?? NOW,
);

export const reasons = (decision: k.AssetDecision): readonly k.AssetDenyReason[] =>
  (decision.verdict === "DENY" ? decision.reasons : []);
