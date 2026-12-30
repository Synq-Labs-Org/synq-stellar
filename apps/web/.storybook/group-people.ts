/** A made-up running group for the members page: who is in, what each holds and what its rules list. */
import { ADA, ago, contract, GROUP, MEI, NOOR, ok, RAVI, uuid } from "./example.ts";
import { peopleLive, somePeople, contactOf } from "./people.ts";

export const LEE = uuid("2");
export const groupMembers = [
  { userId: ADA, displayName: "Ada Example", role: "CREATOR" as const, smartAccount: contract("A") },
  { userId: RAVI, displayName: "Ravi Example", role: "MEMBER" as const, smartAccount: contract("B") },
  { userId: MEI, displayName: "Mei Example", role: "MEMBER" as const, smartAccount: contract("C") },
  { userId: NOOR, displayName: "Noor Example", role: "MEMBER" as const, smartAccount: contract("D") },
  { userId: LEE, displayName: "Lee Example", role: "MEMBER" as const, smartAccount: contract("E") },
];
export const invitedPeople = peopleLive({
  ...somePeople,
  sentInvitations: [{ invitationId: uuid("3"), groupId: GROUP, groupName: "Lisbon trip fund", person: contactOf(uuid("5"), "sam", "Sam Example"),
    createdAt: ago(60), expiresAt: ago(-6 * 1440) }],
});

export const holdersOf = (rows: readonly (readonly [string, string, string])[]) => rows.map(([userId, address, sharesAtoms]) =>
  ({ address, userId, sharesAtoms, member: true, approved: true, payableAt: null }));
export const HOLDERS = holdersOf([[ADA, contract("A"), "400"], [RAVI, contract("B"), "300"], [MEI, contract("C"), "200"], [NOOR, contract("D"), "100"]]);

export const balancesReply = (totalShares: string) => ({
  groupId: GROUP, ledger: 1234, mode: "MIXED", baseAsset: "USDC", totalShares, lockedShares: "0", assets: [], positions: [],
  me: { sharesAtoms: "400", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } },
  value: { status: "UNAVAILABLE", reason: "A price is too old.", prices: [] },
});

const limits = { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
export const version = (addresses: readonly (readonly [string, string])[], approved = true) => ({
  hash: "33".repeat(32), paramsXdr: "00", version: 1, mode: "MIXED", members: addresses.map(([userId, address]) => ({ address, userId, approved })),
  limits: { USDC: limits, XLM: limits }, pools: [], expensePayee: null, price: null, periodSeconds: 86_400, agent: `G${"A".repeat(55)}`,
  approvalDeadline: ago(-14 * 1440), expiresAt: ago(-365 * 1440), agentExpiresAt: ago(-365 * 1440), termsText: null, summary: "Members", changes: null,
});
export const ACTIVE = { ...version(groupMembers.slice(0, 4).map((m) => [m.userId, m.smartAccount])), paused: false, agentRevoked: false, epoch: 1, activeSince: ago(1440) };

export const coinReplies = ({ holders = HOLDERS as readonly object[], total = "1000", active = ACTIVE as object | null, proposal = null as object | null } = {}) => [
  ok(/\/balances$/, balancesReply(total)), ok(/\/holders$/, { holders }),
  ok(/\/terms$/, { vault: null, active, proposal }), ok(/\/withdrawals$/, { withdrawals: [] }),
];

export const coinGroup = {
  groupId: GROUP, status: "READY" as const, newDepositsEnabled: true, mode: "MIXED" as const, baseAsset: "USDC" as const, interfaceVersion: 1, registryVersion: 1,
  assets: [], founders: [contract("A")], pricedDepositDeployed: false, contracts: [],
};
