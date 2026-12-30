/** A euro vault's figures as the screen says them. Whole atoms in, rounded down, never a dollar sign. */
import type { AssetBalances, AssetHolders } from "@sync-stellar/schemas";
import { grouped } from "../../lib/amount.ts";
import { claim } from "../../lib/asset-groups.ts";
import { coinSign } from "../../lib/coins.ts";
import type { Person } from "./Rules.tsx";

export const euros = (atoms: bigint | string): string => `${coinSign("EURC")}${grouped(atoms)}`;

export const euroHeld = (balances: AssetBalances): bigint => BigInt(balances.assets.find((a) => a.asset === "EURC")?.heldAtoms ?? "0");

export interface EuroRow { address: string; userId: string | null; name: string; /** Null: not known. */ atoms: bigint | null }

/**
 * What each person's part comes to: the reader first, then the others of the group, then anyone who still holds a part
 * and is no longer in it. The reader's figure is the contract's own; another's is their shares of what is held.
 */
export function euroRows(people: readonly Person[], me: string, balances: AssetBalances | null, holders: AssetHolders | null): EuroRow[] {
  const mine = people.find((p) => p.userId === me)?.smartAccount ?? null;
  const of = (address: string | null): bigint | null => {
    if (!balances) return null;
    if (address !== null && address === mine) return BigInt(balances.me.claim.usdcAtoms);
    if (!holders) return null;
    const shares = BigInt(holders.holders.find((h) => h.address === address)?.sharesAtoms ?? "0");
    return claim(euroHeld(balances), shares, BigInt(balances.totalShares));
  };
  const known = new Set(people.map((p) => p.smartAccount));
  const others = people.filter((p) => p.userId !== me);
  const gone = (holders?.holders ?? []).filter((h) => !known.has(h.address) && BigInt(h.sharesAtoms) > 0n);
  return [
    { address: mine ?? "", userId: me, name: "You", atoms: of(mine) },
    ...others.map((p) => ({ address: p.smartAccount ?? "", userId: p.userId, name: p.displayName, atoms: of(p.smartAccount) })),
    ...gone.map((h) => ({ address: h.address, userId: h.userId, name: "Former member", atoms: of(h.address) })),
  ];
}
