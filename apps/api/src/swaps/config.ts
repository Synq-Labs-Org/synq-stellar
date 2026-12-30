/**
 * What swaps are configured with. Off unless `SWAPS_ENABLED=1`; nothing is signed unless the chain holds the pinned contract.
 * The relayer and the fee account are those of payments.
 */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { FEE_CEILINGS, verifySwapDeployment, type SwapDeployment } from "@sync-stellar/payments";
import type { AquariusRpc } from "@sync-stellar/plugin-aquarius";
import { TESTNET_SWAP } from "@sync-stellar/schemas";
import type { SwapPriceSource } from "./prices.ts";

export interface SwapOptions {
  readonly enabled: boolean;
  /** Null until the contract is deployed and pinned. */
  readonly deployment: Omit<SwapDeployment, "feeRecipient" | "feeCeilings"> | null;
  /** For tests. */
  readonly rpc?: AquariusRpc;
  readonly prices?: SwapPriceSource;
}

/** The contract is not configurable: it is the deployed one in `TESTNET_SWAP`. */
export function swapsFromEnv(env: NodeJS.ProcessEnv): SwapOptions {
  return { enabled: env.SWAPS_ENABLED === "1", deployment: { contract: TESTNET_SWAP.contract, wasmHash: TESTNET_SWAP.wasmHash } };
}

/** Said once at start. Nothing depends on it: every route that can lead to a signature checks the chain itself. */
export async function checkSwapsAtStart(client: ChainClient, options: SwapOptions, feeRecipient: string, log: (line: string) => void): Promise<void> {
  if (!options.enabled || !options.deployment) return;
  try {
    await verifySwapDeployment(client, { ...options.deployment, feeRecipient, feeCeilings: CEILINGS });
  } catch (error) {
    if (error instanceof Refusal && ["ENV_INVALID", "CONTRACT_NOT_FOUND"].includes(error.code)) {
      log(`swaps are unavailable: the chain does not match the pinned swap contract (${error.detail.invalid ?? error.code})`);
    } else {
      log("the swap contract could not be read yet; it is checked again before anything is signed");
    }
  }
}

export const CEILINGS = FEE_CEILINGS;
