/**
 * DEVELOPER-RUN metered service (Sync team, testnet only). Not an independent vendor.
 * One paid call returns a small computed report over a fresh read of the public testnet RPC.
 */
import type { Chain } from "../../../plugins/mpp/src/index.ts";

export const SERVICE_ID = "sync-testnet-ledger-report";
export const SERVICE_PATH = "/v1/ledger-report";

export function ledgerReport(chain: Chain) {
  return async (requestId: string) => {
    const fees = (await chain.server.getFeeStats()) as unknown as {
      latestLedger: number; sorobanInclusionFee: Record<"min" | "p50" | "p95" | "max" | "transactionCount", string>;
    };
    const health = await chain.server.getHealth();
    const inclusion = fees.sorobanInclusionFee;
    return {
      requestId,
      developerRun: true,
      source: "Soroban testnet RPC getFeeStats + getHealth",
      observedAtLedger: Number(fees.latestLedger),
      latestLedger: health.latestLedger,
      sorobanInclusionFeeStroops: { p50: inclusion.p50, p95: inclusion.p95, max: inclusion.max, sampleTxs: inclusion.transactionCount },
      congestion: Number(inclusion.p95) > 10 * Number(inclusion.min) ? "fee spread is wide" : "fee spread is narrow",
    };
  };
}
