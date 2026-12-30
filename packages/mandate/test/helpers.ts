// Synthetic addresses and preferences for local tests. None of these identify a deployed contract or a real account.
import { StrKey } from "@stellar/stellar-sdk";
import {
  confirmPreferences, FIELD_DEFINITIONS, FIELD_NAMES, parsePreferences,
  type CompileInput, type ConfirmedPreferences, type FieldName, type Preferences,
} from "../src/index.ts";

export const account = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
export const contract = (n: number): string => StrKey.encodeContract(Buffer.alloc(32, n));
export const hex = (n: number): string => n.toString(16).padStart(2, "0").repeat(32);

export const USDC = contract(10);
export const OTHER_ASSET = contract(11);
export const NOW = 1_800_000_000n;
export const USERS = ["asha", "bo", "chen"];

export const VALUES: { [name in FieldName]: unknown } = {
  objective: "INCOME", horizonDays: 90, minLiquidBps: 2000, assets: [USDC, OTHER_ASSET], protocols: ["blend", "defindex"],
  maxPoolExposureBps: 5000, maxActionAtoms: "1000000000", maxTurnoverAtoms: "5000000000", turnoverPeriodSeconds: 86400,
  maxCostAtoms: "10000000", borrowingAllowed: true, debtAsset: OTHER_ASSET, debtCapAtoms: "250000000", minHealthBps: 15000,
  oracleMaxAgeSeconds: 600, oracleMaxDeviationBps: 100, maxExitDays: 7,
};

export function preferences(overrides: Partial<{ [name in FieldName]: unknown }> = {}, sourceIds: string[] = ["m1", "m2"]): Preferences {
  return parsePreferences(Object.fromEntries(FIELD_NAMES.map((name) =>
    [name, { status: "set", value: name in overrides ? overrides[name] : VALUES[name], unit: FIELD_DEFINITIONS[name].unit, sourceMessageIds: sourceIds }])));
}

export function confirmed(userId: string, prefs: Preferences = preferences()): ConfirmedPreferences {
  const candidate = { status: "CANDIDATE" as const, userId, extractor: { kind: "rule-based" as const, name: "test" }, preferences: prefs };
  return confirmPreferences(candidate, userId, new Date(0));
}

export function compileInput(prefs: Preferences = preferences()): CompileInput {
  return {
    members: USERS.map((userId, i) => ({ userId, address: contract(30 - i) })),
    confirmed: USERS.map((userId) => confirmed(userId, prefs)),
    pools: [
      { protocol: "defindex", pool: contract(52), wasmHash: hex(2), asset: USDC },
      { protocol: "blend", pool: contract(51), wasmHash: hex(1), asset: USDC },
      { protocol: "blend", pool: contract(53), wasmHash: hex(3), asset: OTHER_ASSET },
    ],
    context: {
      version: 1, groupId: hex(4), networkId: hex(5), vault: contract(6), authority: contract(7), asset: USDC, agent: account(8),
      agentExpiresAt: NOW + 86400n * 30n, approvalDeadline: NOW + 86400n, expiresAt: NOW + 86400n * 90n, now: NOW,
    },
  };
}
