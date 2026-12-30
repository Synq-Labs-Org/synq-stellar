/** The two chain facts the worker rechecks itself: the mandate's policy epoch and whether a nonce was consumed. */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { ledgerEntries } from "@sync-stellar/ledger";
import type { MovePlan } from "@sync-stellar/kernel";

const hexOf = (v: unknown) => Buffer.from(v as Uint8Array).toString("hex");

interface ActiveMandate {
  hash: Uint8Array; epoch: number; paused: boolean; agent_revoked: boolean;
  params: { vault: string; authority: string; agent: string; network_id: Uint8Array; expires_at: bigint; agent_expires_at: bigint };
}

/** Refuses unless the on-chain mandate is exactly the one the plan was evaluated against and still permits the agent. */
export async function assertPolicy(client: ChainClient, contracts: { mandate: string; authority: string }, plan: MovePlan, now: bigint): Promise<void> {
  const active = (await readContract(client, contracts.mandate, "active")).value as ActiveMandate | null | undefined;
  if (!active) throw new Refusal("NO_ACTIVE_MANDATE");
  const p = active.params;
  const failed = ([
    ["MANDATE_HASH_MISMATCH", hexOf(active.hash) === plan.mandateHash],
    ["EPOCH_MISMATCH", active.epoch === plan.epoch],
    ["MANDATE_PAUSED", !active.paused],
    ["AGENT_REVOKED", !active.agent_revoked],
    ["MANDATE_EXPIRED", now < p.expires_at],
    ["AGENT_EXPIRED", now < p.agent_expires_at],
    ["AGENT_MISMATCH", p.agent === plan.agent],
    ["VAULT_MISMATCH", p.vault === plan.vault],
    ["AUTHORITY_MISMATCH", p.authority === contracts.authority],
    ["NETWORK_MISMATCH", hexOf(p.network_id) === plan.networkId],
  ] as const).find(([, ok]) => !ok);
  if (failed) throw new Refusal(failed[0]);
}

/** The authority contract's persistent `Nonce(holder, nonce)` entry. */
export function nonceKey(authority: string, agent: string, nonce: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(authority).toScAddress(),
    key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Nonce"), Address.fromString(agent).toScVal(), nativeToScVal(Buffer.from(nonce, "hex"), { type: "bytes" })]),
    durability: xdr.ContractDataDurability.persistent,
  }));
}

/** An entry that exists at all, archived or live, means used. `minLedger` rejects an answer from a lagging node. */
export async function isNonceUsed(client: ChainClient, authority: string, agent: string, nonce: string, minLedger = 0): Promise<boolean> {
  const response = await ledgerEntries(client, nonceKey(authority, agent, nonce));
  if (response.latestLedger < minLedger) throw new Refusal("RPC_LAGGING");
  return response.entries.length > 0;
}
