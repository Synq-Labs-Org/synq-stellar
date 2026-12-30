/** Swaps beside payments: the same relayer, fee account, fee prices and budgets, and nothing of the payment routes. */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import type { RelyingParty } from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import { FEES, LIMITS, testnetPrices, type PaymentsOptions } from "../payments/config.ts";
import type { PaymentServices } from "../payments/compose.ts";
import type { SwapOptions } from "./config.ts";
import { createSwaps } from "./service.ts";

/** The least a swap is quoted at; the quote itself rests on a simulation of that very swap. No swap has been sent yet. */
const SWAP_COST = { bidStroops: 300_000n, measurement: "testnet, charged about 253,000 stroops with a plain key as the member" };

export function composeSwaps(deps: {
  pool: Pool; client: ChainClient; relyingParty: RelyingParty; payments: PaymentServices; paymentOptions: PaymentsOptions;
  options: SwapOptions; poll?: { attempts: number; intervalMs: number };
}) {
  const { paymentOptions, payments, ...rest } = deps;
  const fees = paymentOptions.fees ?? FEES;
  return createSwaps({
    ...rest, who: payments.payments.who, relayer: paymentOptions.relayer, reservedSources: paymentOptions.reservedSources,
    feeRecipient: paymentOptions.deployment.feeRecipient, feePrices: paymentOptions.prices ?? testnetPrices(deps.client),
    fees: { ...fees, routes: { ...fees.routes, ASSET_SWAP: SWAP_COST } }, budgets: paymentOptions.budgets ?? LIMITS,
  });
}
