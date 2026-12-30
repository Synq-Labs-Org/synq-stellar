/**
 * Whole-atom sums behind the Money page: the part of a share taken out, what leaving would pay when a part is given up,
 * and the other coin of a deposit. Bigint only. Nothing here is signed; what is signed is read from the signed bytes.
 */
import type { AssetBalances } from "@sync-stellar/schemas";
import { coinAt, type Coin, type Mode } from "../../../lib/asset-groups.ts";
import type { Leg } from "../../../lib/asset-groups-check.ts";

/** `percent` of the free shares, cut and never above them. */
export const partShares = (free: bigint, percent: number): bigint => (free * BigInt(percent)) / 100n;

/**
 * About what each coin pays, leaving out what is given up (the contract's forfeit). Null where it cannot be told: the
 * balances cannot be read, or one of several pools of a coin is given up, whose own holding the server does not send.
 */
export function payout(claim: readonly [bigint, bigint] | null, balances: AssetBalances | null, shares: bigint | null, forfeit: readonly Leg[]): [bigint | null, bigint | null] {
  const of = (coin: Coin, at: 0 | 1): bigint | null => {
    const given = forfeit.filter((l) => l.coin === coin);
    if (!given.length) return claim ? claim[at] : null;
    const asset = balances?.assets.find((a) => a.asset === coin);
    const total = balances ? BigInt(balances.totalShares) : 0n;
    if (!asset || total <= 0n || shares === null) return null;
    const share = (atoms: bigint): bigint => (atoms * shares) / total;
    const pools = balances!.positions.filter((p) => p.asset === coin);
    const gone = pools.filter((p) => given.some((l) => l.kind === "Pool" && l.pool === p.pool)).length;
    const noCash = given.some((l) => l.kind === "Free");
    const unreserved = given.some((l) => l.kind === "Reserved");
    const cash = BigInt(asset.cashAtoms);
    const reserved = BigInt(asset.reservedExitAtoms);
    // With every pool given up, only the cash is left, which the contract slices the same way.
    if (gone === pools.length) return noCash ? 0n : share(unreserved ? cash - reserved : cash);
    if (gone > 0 || !claim) return null;
    const less = claim[at] - (noCash ? share(cash) : unreserved ? share(reserved) : 0n);
    return less > 0n ? less : 0n;
  };
  const first = balances ? coinAt(balances.mode as Mode, 0) : "USDC";
  return ([first, "XLM"] as const).map((c, i) => of(c, i as 0 | 1)) as [bigint | null, bigint | null];
}

/**
 * The other coin in the group's own proportion, rounded up so that what was typed is what binds. Null when the group
 * has no proportion to follow: nothing in it yet, one coin at nothing, or unread.
 */
export function followAtoms(balances: AssetBalances | null, typed: Coin, atoms: bigint): bigint | null {
  if (!balances || balances.totalShares === "0") return null;
  const held = (coin: Coin): bigint => BigInt(balances.assets.find((a) => a.asset === coin)?.heldAtoms ?? "0");
  const from = held(typed);
  const to = held(typed === "USDC" ? "XLM" : "USDC");
  return from > 0n && to > 0n ? (atoms * to + from - 1n) / from : null;
}

/**
 * The most shares these amounts can buy, from what the group holds and has given out as the browser read them. A coin the
 * group holds buys no more than its own proportion, at a price too. Null when there is nothing to hold it against.
 */
export function mostShares(balances: AssetBalances | null, amounts: readonly [bigint, bigint]): bigint | null {
  if (!balances) return null;
  const total = BigInt(balances.totalShares);
  // The first money in gets as many shares as its first coin has atoms.
  if (total === 0n) return amounts[0] || amounts[1];
  let most: bigint | null = null;
  for (const [i, coin] of (["USDC", "XLM"] as const).entries()) {
    const held = BigInt(balances.assets.find((a) => a.asset === coin)?.heldAtoms ?? "0");
    if (held <= 0n || amounts[i]! <= 0n) continue;
    const here = (amounts[i]! * total) / held;
    if (most === null || here < most) most = here;
  }
  return most;
}
