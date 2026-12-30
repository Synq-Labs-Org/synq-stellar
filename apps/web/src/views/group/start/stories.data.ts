/** The made-up groups behind the stories of getting started. The proposal's bytes in `stories.signed.json` are right, so the app's own reading of them runs. */
import { createElement } from "react";
import type { AssetGroupDto } from "@sync-stellar/schemas";
import { setAgentPublicKey, TOKENS } from "../../../lib/pins.ts";
import { setAssetPins } from "../../../lib/asset-groups-check.ts";
import { ADA, ago, ahead, contract, GROUP, HASH, json, LONG_NAME, never, ok, RAVI, refused, EVERYTHING, SIXTEEN, uuid } from "../../../../.storybook/example.ts";
import type { Reply, World } from "../../../../.storybook/world.ts";
import type { PeopleLive } from "../../../lib/usePeople.ts";
import { GroupView, type Tab } from "../../Group.tsx";
import SIGNED from "./stories.signed.json" with { type: "json" };

export { ADA, RAVI, GROUP, LONG_NAME, never, ok, refused, EVERYTHING, json };

export interface Who { userId: string; displayName: string; smartAccount: string | null; role: "CREATOR" | "MEMBER" }
export const ada: Who = { userId: ADA, displayName: "Ada Example", smartAccount: SIGNED.member, role: "CREATOR" };
export const ravi: Who = { userId: RAVI, displayName: "Ravi Example", smartAccount: SIGNED.holder, role: "MEMBER" };
export const sixteen: Who[] = [ada, ...SIXTEEN.slice(1).map((m) => ({ ...m, smartAccount: m.smartAccount ?? contract("Z") }))];

/** What the app needs to have been built with to read these bytes. Returns what puts it back. */
export function withPins(): () => void {
  setAgentPublicKey(SIGNED.agent);
  setAssetPins({ vaultCode: "11".repeat(32), mandateCode: "22".repeat(32), authorityCode: "aa".repeat(32) });
  return () => { setAgentPublicKey(null); setAssetPins(null); };
}

export const group = (over: Partial<AssetGroupDto> = {}): AssetGroupDto => ({
  groupId: GROUP, status: "READY", newDepositsEnabled: true, mode: "MIXED", baseAsset: "USDC", interfaceVersion: 1, registryVersion: 1,
  assets: [{ asset: "USDC", contract: TOKENS.USDC }, { asset: "XLM", contract: TOKENS.XLM }], founders: [SIGNED.member, SIGNED.holder], pricedDepositDeployed: false,
  contracts: [], ...over,
});
export const notStarted = group({ status: "NOT_STARTED", mode: null, baseAsset: null, interfaceVersion: null, registryVersion: null, assets: [], founders: [] });

const limits = { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
/** Rules proposed to the two founders; `signed` names who has signed already. */
export const proposal = (signed: readonly string[] = [], over: Record<string, unknown> = {}) => ({
  hash: SIGNED.hash, paramsXdr: SIGNED.paramsXdr, version: 1, mode: "MIXED" as const,
  members: [ada, ravi].map((m) => ({ address: m.smartAccount!, userId: m.userId, approved: signed.includes(m.userId) })),
  limits: { USDC: limits, XLM: limits }, pools: [], expensePayee: null, periodSeconds: 86_400, agent: SIGNED.agent,
  price: {
    pricedDeposit: false, haircutBps: 200, maxDivergenceBps: 200, minRate: "1", maxRate: "100000000", op: { bps: 200, amountAtoms: "1" },
    member: { bps: 300, amountAtoms: "1" }, period: { bps: 500, amountAtoms: "1" }, lifeBps: 1500, xlmMinBps: 0, xlmMaxBps: 10_000,
  },
  approvalDeadline: ahead(14 * 1440), expiresAt: ahead(365 * 1440), agentExpiresAt: ahead(365 * 1440), termsText: null, summary: "Members: 2", changes: null, ...over,
});
export const active = { ...proposal([ADA, RAVI]), paused: false, agentRevoked: false, epoch: 1, activeSince: ago(1440) };

export const balances = (usdc = "0", xlm = "0") => ({
  groupId: GROUP, ledger: 1, mode: "MIXED", baseAsset: "USDC", totalShares: "0", lockedShares: "0",
  assets: ([["USDC", usdc], ["XLM", xlm]] as const).map(([asset, atoms]) => ({ asset, heldAtoms: atoms, cashAtoms: atoms, reservedExitAtoms: "0", inPoolsAtoms: "0" })),
  positions: [], me: { sharesAtoms: "0", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } },
  value: { status: "UNAVAILABLE", asset: "USDC", reason: "no price", prices: [] },
});

export interface Made { asset?: AssetGroupDto; members?: Who[]; proposal?: unknown; active?: unknown; holds?: string; extra?: Reply[] }
/** The server of one group. `extra` answers first; whatever is left unanswered here is refused. */
export const serve = ({ asset = group(), members = [ada, ravi], proposal: proposed = null, active: inForce = null, holds, extra = [] }: Made = {}): Reply[] => [
  ...extra,
  ok(/\/asset-vault$/, asset),
  ok(new RegExp(`/v1/groups/${GROUP}$`), { group: { id: GROUP, chainGroupId: HASH, name: "Flat 4B", createdBy: members.find((m) => m.role === "CREATOR")!.userId, ...(holds ? { holds } : {}) }, members }),
  ok(/\/balances$/, balances()),
  ok(/\/terms$/, { vault: { pricedDepositSwitch: false, priceSources: [], matchesRegistry: true }, active: inForce, proposal: proposed }),
  ok(/\/holders$/, { holders: [] }),
  ok(/\/withdrawals$/, { withdrawals: [] }),
  refused(EVERYTHING),
];

export const world = (made: Made = {}, rest: World = {}): World => ({ replies: serve(made), ...rest });
/** The address of a tab, with a step of getting started open on it. */
export const at = (tab: Tab, step?: string): string => `#/g/${GROUP}/${tab}${step ? `?start=${step}` : ""}`;
export const stored = (mode: string): Record<string, string> => ({ [`sync.asset-setup:${GROUP}`]: JSON.stringify({ mode }) });

export const invited = (name: string): PeopleLive => ({
  data: {
    contacts: [], received: [], sent: [], groupInvitations: [],
    sentInvitations: [{ invitationId: "1", groupId: GROUP, groupName: "Flat 4B", person: { userId: uuid("e"), username: "noor", displayName: name, photo: null }, createdAt: ago(60), expiresAt: ahead(1440) }],
  },
  error: null, loading: false, reload: () => {},
}) as unknown as PeopleLive;

/** The whole group page, which decides for itself what stands on the tab. */
export const groupPage = (tab: Tab, people?: PeopleLive) => () =>
  createElement(GroupView, { groupId: GROUP, tab, me: ADA, onAccessLost: () => {}, open: () => () => {}, ...(people ? { people } : {}) });
