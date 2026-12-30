/**
 * What no signed terms name and a group is therefore held to: where its vault reads prices, its priced deposit switch,
 * and the code of the pools money is lent to. Checked before a group is paid into or given new rules, never before
 * someone leaves, pauses or revokes.
 */
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { CHAINLINK_TESTNET } from "@sync-stellar/oracle-chainlink";
import { REFLECTOR_TESTNET } from "@sync-stellar/oracle-reflector";
import { BLEND_POOL } from "@sync-stellar/plugin-blend";
import type { AssetGroup } from "./types.ts";

export interface OracleConfig {
  readonly reflector: string; readonly reflectorHash: string; readonly chainlink: string; readonly chainlinkHash: string;
  readonly feedXlm: string; readonly feedUsdc: string;
}

export const PINNED_ORACLE: OracleConfig = {
  reflector: REFLECTOR_TESTNET.externalMarkets.contractId, reflectorHash: REFLECTOR_TESTNET.externalMarkets.wasmHash,
  chainlink: CHAINLINK_TESTNET.xlmUsd.proxyId, chainlinkHash: CHAINLINK_TESTNET.xlmUsd.proxyWasmHash,
  feedXlm: CHAINLINK_TESTNET.xlmUsd.feedId, feedUsdc: CHAINLINK_TESTNET.usdcUsd.feedId,
};

/** The Blend pool code. A pool running it cannot replace its code; a pool running anything else might. */
export const PINNED_POOL_CODE: string = BLEND_POOL.wasmHash;

export interface VaultSources { readonly pricedDeposit: boolean; readonly oracles: readonly OracleConfig[] }

const hex = (v: unknown): string => Buffer.from(v as Uint8Array).toString("hex");

/** The price sources and the switch exactly as the vault holds them. */
export async function readSources(client: ChainClient, vault: string): Promise<VaultSources> {
  const config = (await readContract(client, vault, "config", [])).value as {
    allow_priced_deposit?: unknown;
    oracle?: { reflector: string; reflector_hash: unknown; chainlink: string; chainlink_hash: unknown; feed_xlm: unknown; feed_usdc: unknown }[];
  } | null;
  if (!config || typeof config.allow_priced_deposit !== "boolean" || !Array.isArray(config.oracle)) throw new Refusal("READ_FAILED", { fn: "config" });
  return {
    pricedDeposit: config.allow_priced_deposit,
    oracles: config.oracle.map((o) => ({
      reflector: o.reflector, reflectorHash: hex(o.reflector_hash), chainlink: o.chainlink, chainlinkHash: hex(o.chainlink_hash),
      feedXlm: hex(o.feed_xlm), feedUsdc: hex(o.feed_usdc),
    })),
  };
}

/** A two-asset vault reads exactly the pinned sources, a one-asset vault none; the switch is what was recorded. */
export function sourcesMatch(group: AssetGroup, found: VaultSources, pinned: OracleConfig | null): boolean {
  if (found.pricedDeposit !== group.pricedAllowed) return false;
  if (group.mode !== "MIXED") return found.oracles.length === 0 && !found.pricedDeposit;
  const [one, ...more] = found.oracles;
  return !!pinned && !!one && more.length === 0 && (Object.keys(pinned) as (keyof OracleConfig)[]).every((k) => one[k] === pinned[k]);
}

export async function verifySources(client: ChainClient, group: AssetGroup, pinned: OracleConfig | null): Promise<void> {
  if (!sourcesMatch(group, await readSources(client, group.addresses.vault), pinned)) {
    throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "price_sources" });
  }
}

/** Every pool named by terms, or holding a position, must run the pinned code, by its rule and on the ledger. */
export async function verifyPools(client: ChainClient, pools: readonly { pool: string; wasmHash?: string }[]): Promise<void> {
  const refused = () => new Refusal("CAPABILITY_UNAVAILABLE", { field: "pool_code" });
  if (pools.some((p) => p.wasmHash !== undefined && p.wasmHash !== PINNED_POOL_CODE)) throw refused();
  for (const pool of new Set(pools.map((p) => p.pool))) {
    if ((await readContractIdentity(client, pool)).wasmHash !== PINNED_POOL_CODE) throw refused();
  }
}
