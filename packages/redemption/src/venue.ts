/**
 * One venue position of a vault, as the vault and the venue report it. Shared by the holdings screen and the redemption
 * worker, so that both count a position the same way. Reads only. Null is "not known", never zero.
 */
import { nativeToScVal, type xdr } from "@stellar/stellar-sdk";
import { readBalances, readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { addressVal } from "./chain.ts";

/** One read: the caller decides how often to try and which failures mean "not known". */
export type ReadPart = <T>(read: () => Promise<T>) => Promise<T | null>;

export interface VenueHolding {
  /** What the vault has tracked for this venue. Null when it could not be read, or the vault holds nothing there. */
  readonly position: { readonly receipt: string; readonly held: bigint } | null;
  /** As the vault counts it: no more than it bought, and no more than it still has. */
  readonly backed: bigint | null;
  /** The venue's own `value` of those receipts, in base atoms. */
  readonly value: bigint | null;
  /** The same figure for the part the venue says it can turn into the base asset now (`max_exit`). */
  readonly exitNow: bigint | null;
}

const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });

export async function readVenueHolding(client: ChainClient, vault: string, venue: string, part: ReadPart): Promise<VenueHolding> {
  const call = async <T>(contract: string, fn: string, args: xdr.ScVal[]) => (await readContract(client, contract, fn, args)).value as T;
  const position = (await part(() => call<{ receipt: string; held: bigint } | null>(vault, "venue_position", [addressVal(venue)]))) ?? null;
  const balance = position && await part(async () => (await readBalances(client, [{ token: position.receipt, holder: vault }]))[0]!.atoms);
  const backed = !position || balance === null ? null : balance < position.held ? balance : position.held;
  if (backed === 0n) return { position, backed, value: 0n, exitNow: 0n };
  const worth = (receipts: bigint) => part(async () => {
    const v = await call<bigint>(venue, "value", [i128(receipts)]);
    if (v < 0n) throw new Refusal("READ_FAILED", { contract: venue, fn: "value" });
    return v;
  });
  const value = backed === null ? null : await worth(backed);
  let exitNow: bigint | null = null;
  if (backed !== null && value !== null) {
    const sellable = await part(() => call<bigint>(venue, "max_exit", [i128(backed)]));
    exitNow = sellable === null ? null : sellable >= backed ? value : sellable <= 0n ? 0n : await worth(sellable);
  }
  return { position, backed, value, exitNow };
}
