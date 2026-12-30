/** Unsigned calls with their whole expected authorization. There is no builder for any other function or recipient. */
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import type { ExpectedAuth, Invocation } from "@sync-stellar/chain-stellar";
import type { SpotOrder } from "./quote.ts";
import type { Route } from "./pins.ts";

export interface VenueRequest {
  readonly call: Omit<Invocation, "sub">;
  readonly auth: readonly ExpectedAuth[];
}

/**
 * For a venue whose vault is a plain account, as in the standalone testnet proof. The group vault is called through
 * `execute` instead, with the ticket fields below; its own contract authorizes the nested transfer.
 */
export function venueRequest(owner: string, venue: string, route: Route, side: SpotOrder["side"], venueAmount: bigint): VenueRequest {
  const amount = nativeToScVal(venueAmount, { type: "i128" });
  const fn = side === "ENTER" ? "enter" : "exit";
  const call = { contract: venue, fn, args: [amount] };
  const transfer = {
    contract: side === "ENTER" ? route.base : route.receipt,
    fn: "transfer",
    args: [Address.fromString(owner).toScVal(), Address.fromString(venue).toScVal(), amount],
  };
  return { call, auth: [{ address: owner, invocation: { ...call, sub: [transfer] } }] };
}

/** The venue-specific fields of the vault's Ticket; the kernel adds agent, lease, nonce, hashes. */
export const ticketFields = (o: SpotOrder) => ({
  action: o.actionBit, pool: o.venue, asset: o.asset, amount: o.amount, minEffect: o.minEffect, deadline: o.deadline,
});
