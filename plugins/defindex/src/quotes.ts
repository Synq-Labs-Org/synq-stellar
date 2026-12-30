/**
 * The DeFindex vault's own arithmetic, for planning. Source: github.com/defindex-io/stellar-contracts at
 * 7addd6f659b1cb53fcac2f605a51a00007f65645, vault/src/{funds,report,deposit,utils}.rs. The contracts stay
 * authoritative: on chain, valuation is `get_asset_amounts_per_shares`.
 */
import { Refusal, checkI128 } from "@sync-stellar/domain";

/** The per-strategy fee report the vault keeps. */
export interface FeeReport {
  readonly prevBalance: bigint;
  readonly gainsOrLosses: bigint;
  readonly lockedFee: bigint;
}

/** The report after the vault locks fees on every gain up to `strategyBalance`. */
export function lockFees(report: FeeReport, strategyBalance: bigint, vaultFeeBps: bigint): FeeReport {
  const prev = report.prevBalance === 0n ? strategyBalance : report.prevBalance;
  const gains = report.gainsOrLosses + strategyBalance - prev;
  if (gains <= 0n) return { prevBalance: strategyBalance, gainsOrLosses: gains, lockedFee: report.lockedFee };
  return { prevBalance: strategyBalance, gainsOrLosses: 0n, lockedFee: report.lockedFee + (gains * vaultFeeBps) / 10_000n };
}

export interface Holdings {
  readonly idle: bigint;
  /** The strategy's balance for the vault, before fees. */
  readonly strategyBalance: bigint;
}

/** Net assets of the whole vault. The protocol's cut is taken out of `lockedFee`, never charged on top of it. */
export function netTotal(holdings: Holdings, report: FeeReport, vaultFeeBps: bigint): bigint {
  const locked = lockFees(report, holdings.strategyBalance, vaultFeeBps).lockedFee;
  if (locked > holdings.strategyBalance) throw new Refusal("WRONG_LOCKED_FEES");
  return holdings.idle + holdings.strategyBalance - locked;
}

export function valueOfShares(shares: bigint, netAssets: bigint, totalSupply: bigint): bigint {
  checkI128(shares);
  if (totalSupply <= 0n || shares > totalSupply) throw new Refusal("SHARES_OVER_SUPPLY");
  return (netAssets * shares) / totalSupply;
}

/** Shares a single-asset deposit mints, given the net assets before it. */
export function sharesForDeposit(amount: bigint, netAssets: bigint, totalSupply: bigint): bigint {
  checkI128(amount);
  if (amount === 0n) throw new Refusal("ZERO_AMOUNT");
  if (totalSupply <= 0n || netAssets <= 0n) throw new Refusal("QUOTE_UNAVAILABLE");
  const shares = (totalSupply * amount) / netAssets;
  if (shares === 0n) throw new Refusal("ZERO_AMOUNT");
  return shares;
}
