/**
 * How a coin is written and what its issuer can do with it, from the reviewed list the server uses
 * (packages/schemas/src/coins.ts). A coin not on that list has no sign, no name and no sentence here.
 */
import { REVIEWED_COINS, type CoinCode } from "@sync-stellar/schemas";
import { grouped } from "./amount.ts";

export type { CoinCode };
/** "€" for EURC, "$" for USDC, nothing for XLM. A euro is never written with a dollar sign. */
export const coinSign = (coin: CoinCode): string => REVIEWED_COINS[coin].sign;
export const coinName = (coin: CoinCode): string => REVIEWED_COINS[coin].name;
/** The amount with its coin's code, which is how the app writes money: "12.5 EURC". */
export const moneyText = (atoms: string | bigint, coin: CoinCode): string => `${grouped(atoms)} ${coin}`;

/** What the issuer can do with a holder's coins, or null where nobody can do anything. */
export function issuerPowers(coin: CoinCode): string | null {
  const { issuerName, issuerCanFreeze, issuerCanTakeBack } = REVIEWED_COINS[coin];
  if (issuerName === null || (!issuerCanFreeze && !issuerCanTakeBack)) return null;
  if (issuerCanFreeze && issuerCanTakeBack) return `${issuerName} issues ${coin}. It can freeze it, or take it back.`;
  return `${issuerName} issues ${coin}. It can ${issuerCanFreeze ? "freeze it, but not take it back" : "take it back, but not freeze it"}.`;
}

export const NO_EURO_POOL = "There is no reviewed lending pool for EURC yet, so euros stay as cash in the vault.";
