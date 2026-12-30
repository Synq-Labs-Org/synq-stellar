/**
 * Made-up rules, people and replies for the stories of Decisions, Strategies and Stop. The rules are real signed bytes,
 * so that the app's own reading and checks run. Nothing here is real, and only story files import it.
 */
import { assetOperationSchema, type AssetHolders, type AssetTermsDto, type AssetTermsView, type AssetGroupDto } from "@sync-stellar/schemas";
import type { Reply } from "../../../../.storybook/world.ts";
import { ADA, GROUP, json, LONG_NAME, onePasskey, RAVI, refused } from "../../../../.storybook/example.ts";
import { setAssetPins } from "../../../lib/asset-groups-check.ts";
import { setReviewedPools } from "../../../lib/asset-groups-terms.ts";
import { NODE_URL } from "../../../lib/chain-read.ts";
import { TESTNET_NETWORK_ID } from "../../../lib/network.ts";
import { setAgentPublicKey, TOKENS } from "../../../lib/pins.ts";
import BYTES from "./story-bytes.json" with { type: "json" };

export { ADA, BYTES, GROUP, LONG_NAME, RAVI };

export const PEOPLE = [{ userId: ADA, displayName: "Ada Example", smartAccount: BYTES.me }, { userId: RAVI, displayName: "Ravi Example", smartAccount: BYTES.other }];
export const names = (id: string): string => PEOPLE.find((p) => p.userId === id)?.displayName ?? "Former member";
export const NOW = BYTES.now;
const at = (seconds: number): string => new Date((BYTES.seconds + seconds) * 1000).toISOString();

export const group = (over: Partial<AssetGroupDto> = {}): AssetGroupDto => ({
  groupId: GROUP, status: "READY", newDepositsEnabled: true, mode: "MIXED", baseAsset: "USDC", interfaceVersion: 1, registryVersion: 1,
  assets: [{ asset: "USDC", contract: TOKENS.USDC }, { asset: "XLM", contract: TOKENS.XLM }], founders: [BYTES.me, BYTES.other], pricedDepositDeployed: false,
  contracts: [
    { role: "vault", address: BYTES.vault, wasmHash: BYTES.pins.vaultCode, transaction: null },
    { role: "mandate", address: BYTES.mandate, wasmHash: BYTES.pins.mandateCode, transaction: null },
    { role: "authority", address: BYTES.third, wasmHash: BYTES.pins.authorityCode, transaction: null },
  ], ...over,
});

const limits = { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };

export function terms(of: keyof typeof BYTES.rules, approved: readonly string[] = [BYTES.me, BYTES.other], over: Partial<AssetTermsDto> = {}): AssetTermsDto {
  return {
    ...BYTES.rules[of], mode: "MIXED",
    members: [{ address: BYTES.me, userId: ADA, approved: approved.includes(BYTES.me) }, { address: BYTES.other, userId: RAVI, approved: approved.includes(BYTES.other) }],
    limits: { USDC: limits, XLM: limits }, pools: [], expensePayee: null, price: null, periodSeconds: 86_400, agent: BYTES.agent,
    approvalDeadline: at(14 * 86_400), expiresAt: at(365 * 86_400), agentExpiresAt: at(365 * 86_400), termsText: null, summary: "Example", changes: null, ...over,
  };
}

export const inForce = (of: keyof typeof BYTES.rules = "lending40", over: Partial<NonNullable<AssetTermsView["active"]>> = {}): NonNullable<AssetTermsView["active"]> =>
  ({ ...terms(of), paused: false, agentRevoked: false, epoch: 1, activeSince: at(-86_400), ...over });

export const VAULT_SOURCES = { pricedDepositSwitch: false, priceSources: [], matchesRegistry: true };
export const view = (active: AssetTermsView["active"] = inForce(), proposal: AssetTermsDto | null = null, over: Partial<AssetTermsView> = {}): AssetTermsView =>
  ({ vault: VAULT_SOURCES, active, proposal, ...over });

export const holders = (over: Partial<AssetHolders["holders"][number]>[] = [{}]): AssetHolders => ({
  holders: over.map((o) => ({ address: BYTES.me, userId: ADA, sharesAtoms: "100000000", member: true, approved: true, payableAt: null, ...o })),
});

export const balances = (usdc: [cash: string, lent: string] = ["3000000000", "1800000000"], xlm = "12000000000") => ({
  groupId: GROUP, ledger: 1234, mode: "MIXED", baseAsset: "USDC", totalShares: "1000000000", lockedShares: "0",
  assets: [
    { asset: "USDC", heldAtoms: String(BigInt(usdc[0]) + BigInt(usdc[1])), cashAtoms: usdc[0], reservedExitAtoms: "0", inPoolsAtoms: usdc[1] },
    { asset: "XLM", heldAtoms: xlm, cashAtoms: xlm, reservedExitAtoms: "0", inPoolsAtoms: "0" },
  ],
  positions: [{ pool: BYTES.pool, asset: "USDC" }],
  me: { sharesAtoms: "100000000", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } },
  value: { status: "UNAVAILABLE", reason: "STALE", prices: [] },
});

const pause = assetOperationSchema.parse({ ...BYTES.pause, groupId: GROUP, networkId: TESTNET_NETWORK_ID });
const result = { operationId: pause.operationId, groupId: GROUP, executionId: "77777777-7777-4777-8777-777777777777" };
const transaction = (finality: "PENDING" | "CONFIRMED") => (finality === "CONFIRMED"
  ? { finality, state: "CONFIRMED", txHash: "55".repeat(32), ledger: 9 } : { finality, state: "SUBMITTED", txHash: "55".repeat(32) });

/** The pause, from the request to the ledger's answer. `signature` replaces what the server says to the signature. */
export const pausing = (signature?: Reply, finality: "PENDING" | "CONFIRMED" = "CONFIRMED"): Reply[] => [
  [new RegExp(NODE_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), () => json(BYTES.nodeEntries)],
  onePasskey,
  [/\/pause$/, () => json(pause)],
  signature ?? [/\/signature$/, () => json({ ...result, transaction: transaction(finality) })],
  [/\/executions\//, () => json({ ...result, kind: "PAUSE", transaction: transaction(finality), denialCode: null, effect: null, updatedAt: at(0) })],
  refused(/./),
];

/** The pins an approval is checked against, for the stories that reach the passkey. */
export function pin(): void {
  setAssetPins(BYTES.pins);
  setAgentPublicKey(BYTES.agent);
  // The made-up pool stands on the reviewed list in place of the real one, with the code the made-up rules name.
  setReviewedPools([{ pool: BYTES.pool, codeHash: "55".repeat(32), coins: [TOKENS.USDC, TOKENS.XLM] }]);
}
