/** Confirmed vault and authority state, read by simulation and ledger entries. Nothing is signed or sent. */
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { addressVal, ledgerEntries } from "@sync-stellar/ledger";

export interface Valuation { idle: bigint; positions: bigint; debt: bigint; nav: bigint; total_shares: bigint; reserved_exits: bigint; ledger: number }

export const readValuation = async (client: ChainClient, vault: string): Promise<Valuation> =>
  (await readContract(client, vault, "valuation")).value as Valuation;

export const readShares = async (client: ChainClient, vault: string, member: string, fn: "shares" | "locked" = "shares"): Promise<bigint> =>
  (await readContract(client, vault, fn, [addressVal(member)])).value as bigint;

export async function readPositionValue(client: ChainClient, vault: string, pool: string): Promise<bigint> {
  const p = (await readContract(client, vault, "position", [addressVal(pool)])).value as { supply: bigint; collateral: bigint };
  return p.supply + p.collateral;
}

/** The authority's running period total. Zero only when no entry exists or its window has passed. */
export async function readPeriodSpent(client: ChainClient, authority: string, periodSecs: bigint, now: bigint): Promise<bigint> {
  const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(authority).toScAddress(), key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Period")]),
    durability: xdr.ContractDataDurability.persistent,
  }));
  const entry = (await ledgerEntries(client, key)).entries[0]?.val;
  if (!entry || entry.type !== "contractData") return 0n;
  const use = scValToNative(entry.contractData.val) as { start: bigint; used: bigint };
  return now - use.start >= periodSecs ? 0n : use.used;
}
