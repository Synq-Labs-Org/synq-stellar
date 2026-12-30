/** Each coin in its uses, for the orbs. Whole atoms; a size is only a drawing, never an amount. */
import type { AssetBalances } from "@sync-stellar/schemas";
import { coinsOf, type Coin, type Mode } from "../../../lib/asset-groups.ts";

export interface Place {
  coin: Coin;
  use: "cash" | "lent";
  /** Null when it cannot be read. */
  atoms: bigint | null;
  /** Of that coin's whole holding, in thousandths. Null when unknown or nothing is held. */
  thousandths: number | null;
  setAside: bigint;
  pools: string[];
}

export function places(mode: Mode, balances: AssetBalances | null): Place[] {
  return coinsOf(mode).flatMap((coin): Place[] => {
    const found = balances?.assets.find((a) => a.asset === coin);
    if (!found) return [{ coin, use: "cash", atoms: null, thousandths: null, setAside: 0n, pools: [] }];
    const [cash, lent, held] = [BigInt(found.cashAtoms), BigInt(found.inPoolsAtoms), BigInt(found.heldAtoms)];
    const part = (atoms: bigint) => (held > 0n ? Number((atoms * 1000n) / held) : null);
    const cashPlace: Place = { coin, use: "cash", atoms: cash, thousandths: part(cash), setAside: BigInt(found.reservedExitAtoms), pools: [] };
    if (lent <= 0n) return [cashPlace];
    const pools = balances!.positions.filter((p) => p.asset === coin).map((p) => p.pool);
    const lentPlace: Place = { coin, use: "lent", atoms: lent, thousandths: part(lent), setAside: 0n, pools };
    return cash > 0n ? [cashPlace, lentPlace] : [lentPlace];
  });
}

/** "37.5%", cut and never rounded up. */
export const shareWords = (thousandths: number): string => (thousandths === 0 ? "less than 0.1%" : `${Math.floor(thousandths / 10)}${thousandths % 10 ? `.${thousandths % 10}` : ""}%`);
