/**
 * The assets money may be in: native XLM and Circle's testnet USDC. A version is never edited once released; a change
 * is a new version. An asset is found by its ID, contract or code and issuer, never by its ticker.
 *
 * USDC issuer as published by Circle: https://developers.circle.com/stablecoins/usdc-contract-addresses. The contracts
 * are the Stellar Asset Contracts derived from the asset and the network passphrase, which `checkAssetRegistry` reads back.
 */
import { Asset } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { defineAsset, Refusal, STELLAR_TESTNET_EPOCH, testnetDescriptor, TESTNET_PASSPHRASE, type AssetRef } from "@sync-stellar/domain";

const NETWORK_ID = testnetDescriptor("https://localhost").networkId;
export const ASSET_REGISTRY_VERSION = 1;

const CIRCLE_TESTNET_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const base = { network: "STELLAR", networkId: NETWORK_ID, epoch: STELLAR_TESTNET_EPOCH, decimals: 7 } as const;

export const XLM = defineAsset({ ...base, symbol: "XLM", kind: "NATIVE", contract: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" });
export const USDC = defineAsset({
  ...base, symbol: "USDC", kind: "STELLAR_ISSUED", issuer: CIRCLE_TESTNET_ISSUER, contract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
});

export const ASSETS: readonly AssetRef[] = Object.freeze([XLM, USDC]);

const only = (found: AssetRef | undefined): AssetRef => {
  if (!found) throw new Refusal("ASSET_UNKNOWN");
  return found;
};

export const requireAsset = (id: string): AssetRef => only(ASSETS.find((a) => a.id === id));
export const assetByContract = (contract: string): AssetRef => only(ASSETS.find((a) => a.contract === contract));
/** A classic Stellar asset by code and issuer; native XLM has neither. Another issuer's "USDC" is not USDC. */
export const assetByCode = (code: string, issuer: string | null): AssetRef =>
  only(ASSETS.find((a) => (a.kind === "NATIVE" ? issuer === null && code === "XLM" : a.symbol === code && a.issuer === issuer)));

export const stellarAsset = (a: AssetRef): Asset => (a.kind === "NATIVE" ? Asset.native() : new Asset(a.symbol, a.issuer!));

export interface AssetCheck { readonly asset: AssetRef; readonly name: string; readonly symbol: string; readonly decimals: number; readonly ledger: number }

/** Reads only. Refuses unless every registered contract is the asset's own, with the registered decimals. */
export async function checkAssetRegistry(client: ChainClient, assets: readonly AssetRef[] = ASSETS): Promise<AssetCheck[]> {
  return Promise.all(assets.map(async (asset) => {
    const name = asset.kind === "NATIVE" ? "native" : `${asset.symbol}:${asset.issuer}`;
    const refuse = (field: string) => new Refusal("ASSET_MISMATCH", { field, asset: asset.symbol });
    if (asset.networkId !== client.network.networkId) throw refuse("network");
    if (stellarAsset(asset).contractId(TESTNET_PASSPHRASE) !== asset.contract) throw refuse("contract");
    const identity = await readContractIdentity(client, asset.contract);
    // A token written to look like the asset is ordinary code, not the network's own asset contract.
    if (identity.kind !== "SAC" || identity.asset !== name) throw refuse("identity");
    const [decimals, symbol] = await Promise.all([readContract(client, asset.contract, "decimals"), readContract(client, asset.contract, "symbol")]);
    if (decimals.value !== asset.decimals) throw refuse("decimals");
    return { asset, name, symbol: String(symbol.value), decimals: asset.decimals, ledger: identity.ledger };
  }));
}
