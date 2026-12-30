/**
 * The assets payments may be in: native XLM and Circle's testnet USDC. A version is never edited once released; a change
 * is a new version. An asset is found by its ID, contract or code and issuer, never by its ticker.
 *
 * The contracts are the Stellar Asset Contracts derived from the asset and the network passphrase, which
 * `checkAssetRegistry` reads back.
 */
import { Asset } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { defineAsset, Refusal, STELLAR_TESTNET_EPOCH, testnetDescriptor, TESTNET_PASSPHRASE, type AssetRef } from "@sync-stellar/domain";
import { REVIEWED_COINS, type ReviewedCoin } from "@sync-stellar/schemas/coins";

const NETWORK_ID = testnetDescriptor("https://localhost").networkId;
export const ASSET_REGISTRY_VERSION = 1;

const base = { network: "STELLAR", networkId: NETWORK_ID, epoch: STELLAR_TESTNET_EPOCH } as const;

/** An asset as the reviewed list has it (`@sync-stellar/schemas/coins`), which is the only place a coin is written. */
const reviewed = (c: ReviewedCoin): AssetRef => defineAsset({
  ...base, symbol: c.code, decimals: c.decimals, contract: c.contract,
  ...(c.issuer === null ? { kind: "NATIVE" as const } : { kind: "STELLAR_ISSUED" as const, issuer: c.issuer }),
});

export const XLM = reviewed(REVIEWED_COINS.XLM);
export const USDC = reviewed(REVIEWED_COINS.USDC);
/** Held by euro groups and sent from linked wallets. The payment router takes XLM and USDC only. */
export const EURC = reviewed(REVIEWED_COINS.EURC);

/** What payments, requests and invoices move. */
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
