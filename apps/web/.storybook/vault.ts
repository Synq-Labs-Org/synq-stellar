/** A made-up pool, its market, its withdrawals and a member's deposits, in the server's own shapes. */
import type { DepositIntent, FundingStatus, Health, Market, Redemption, VaultView } from "@sync-stellar/schemas";
import { ADA, ago, ahead, contract, GROUP, HASH, ok, RAVI, TX } from "./example.ts";

/** What the money pages ask about the background services; `stopped` names the ones the server says are not running. */
export const health = (...stopped: (keyof NonNullable<Health["services"]>)[]) => {
  const of = (name: keyof NonNullable<Health["services"]>) => (stopped.includes(name) ? "NOT_RUNNING" as const : "RUNNING" as const);
  return ok(/\/healthz$/, { status: "OK", checks: { database: "UP", rpc: "UP", temporal: "UP" }, services: {
    withdrawals: of("withdrawals"), groupWithdrawals: of("groupWithdrawals"), otherChainPayments: of("otherChainPayments"),
    invoices: of("invoices"), tasks: of("tasks"), agent: of("agent"), groupAgent: of("groupAgent"),
  } } satisfies Health);
};

type Confirmed = NonNullable<VaultView["confirmed"]>;
export const vaultView = (over: Partial<VaultView> = {}, confirmed: Partial<Confirmed> = {}): VaultView => ({
  groupId: GROUP, quality: "OK", evidence: "TESTNET_LIVE", pending: [],
  confirmed: {
    ledger: 1000, observedAt: ago(2), navAtoms: "25000000000", liquidAtoms: "9000000000", reservedExitAtoms: "1000000000",
    totalShares: "25000000000", myShares: "5000000000", myLockedShares: "0", ...confirmed,
  },
  ...over,
});

export const market = (over: Partial<Market> = {}): Market => ({
  groupId: GROUP, snapshotId: HASH, quality: "OK", ageSeconds: 40, rates: [],
  observations: [
    { source: "Reflector", pair: "XLM/USDC", evidence: "TESTNET_READ", developerLiquidity: false, quality: "OK", priceAtoms: "1100000", decimals: 7, ledger: 1000, observedAt: ago(1) },
    { source: "Our test pool", pair: "BTC/USDC", evidence: "TESTNET_LIVE", developerLiquidity: true, quality: "STALE", reason: "Not updated for an hour" },
  ],
  ...over,
});

export const redemption = (over: Partial<Redemption> = {}): Redemption => ({
  requestId: "7", memberId: ADA, mine: true, state: "OPEN", reason: "POOL_ILLIQUID", estimatedAtoms: "500000000", setAsideAtoms: null,
  payoutAtoms: null, txHash: null, deadline: ahead(6 * 1440), updatedAt: ago(5), unwindFrom: null, ...over,
});
export const otherRedemption = redemption({ requestId: "8", memberId: RAVI, mine: false });

export const intent = (over: Partial<DepositIntent> = {}): DepositIntent => ({
  intentId: HASH, groupId: GROUP, route: "REFERENCED", receiver: contract("R"), muxId: "42", expectedAtoms: "1000000000",
  minSharesAtoms: "990000000", feeAtoms: "0", mandateHash: "b".repeat(64), expiresAt: ahead(1440), member: contract("A"), expectedSharesAtoms: "1000000000", ...over,
});

type Waiting = Extract<FundingStatus, { funded: false }>;
export const funding = (over: Partial<Waiting> = {}): FundingStatus => ({
  intentId: HASH, groupId: GROUP, route: "REFERENCED", flags: [], sourceTxHash: null, destinationTxHash: null, updatedAt: ago(1),
  funded: false, state: "READY", ...over,
});
export const credited = (): FundingStatus => ({
  intentId: HASH, groupId: GROUP, route: "REFERENCED", flags: [], sourceTxHash: TX, destinationTxHash: TX, updatedAt: ago(1),
  funded: true, state: "CREDITED", creditedAtoms: "1000000000", creditedShares: "1000000000", creditTxHash: TX, creditLedger: 1002,
});
