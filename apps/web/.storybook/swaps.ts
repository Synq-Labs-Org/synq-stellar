/** A made-up swap with its real signed bytes from the unit tests' fixtures, so that the review's own check runs. */
import type { SwapDto, SwapSigningPayload } from "@sync-stellar/schemas";
import { rememberSwap, setSwapPins, type SwapAsked } from "../src/lib/swaps.ts";
import { HASH, json, node, ok, onePasskey, SIGNED } from "./example.ts";
import type { Reply, World } from "./world.ts";

const made = SIGNED.swap as unknown as { swap: SwapDto; asked: SwapAsked; payload: SwapSigningPayload };
export const swapOf = (over: Partial<SwapDto> = {}): SwapDto => ({ ...made.swap, ...over });
export const SWAP_ID = made.swap.id;
export const availability = { status: "ENABLED" as const, reason: null, pool: made.swap.pool, contract: made.swap.contract, feeRecipient: made.swap.feeRecipient };

export function swapWorld(swap: Partial<SwapDto> = {}, extra: Reply[] = []): World {
  const view = swapOf(swap);
  return { now: SIGNED.now, replies: [
    ...extra,
    node(made.payload.expiresLedger - 20),
    onePasskey,
    ok(/\/swap-availability$/, availability),
    ok(/\/signing-payload$/, made.payload),
    ok(/\/authorizations$/, { ...view, state: "SIGNED", next: ["SUBMIT"] }),
    ok(/\/submit$/, { ...view, state: "SUBMITTED", next: [] }),
    ok(/\/cancel$/, { ...view, state: "CANCELLED", closed: true, next: [] }),
    ok(/\/asset-swaps$/, { swaps: [] }),
    [/\/asset-swaps\/[0-9a-f]+$/, () => json(view)],
    ok(/\/me\/balances$/, { networkId: HASH, account: { address: made.swap.account, deployed: true, balances: [{ asset: "XLM", atoms: "1000000000" }, { asset: "USDC", atoms: "2505000000" }] }, wallets: [] }),
  ] };
}

/** As if this tab had asked for the swap, with the fixtures' own contracts pinned. */
export const swapStartedHere = (): void => {
  setSwapPins(SIGNED.swapPins as never);
  rememberSwap(made.swap.id, made.asked);
};
