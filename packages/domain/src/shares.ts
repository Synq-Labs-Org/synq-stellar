import { checkI128, mulDivFloor } from "./amount.ts";
import { Refusal } from "./refusal.ts";

/**
 * Off-chain mirror of the vault's share arithmetic. The contract is authoritative.
 * Both directions round down, so rounding never favours the caller over remaining members.
 */
export function sharesForDeposit(amount: bigint, navBefore: bigint, supply: bigint): bigint {
  checkI128(amount); checkI128(navBefore); checkI128(supply);
  if (amount === 0n) throw new Refusal("ZERO_AMOUNT");
  if (supply === 0n) {
    if (navBefore !== 0n) throw new Refusal("UNRECONCILED_ASSETS");
    return amount;
  }
  if (navBefore === 0n) throw new Refusal("VAULT_INSOLVENT");
  const shares = mulDivFloor(amount, supply, navBefore);
  if (shares === 0n) throw new Refusal("ZERO_SHARES");
  return shares;
}

export function assetsForShares(shares: bigint, nav: bigint, supply: bigint): bigint {
  checkI128(shares);
  if (shares === 0n) throw new Refusal("ZERO_AMOUNT");
  if (shares > supply) throw new Refusal("INSUFFICIENT_SHARES");
  return mulDivFloor(shares, nav, supply);
}
