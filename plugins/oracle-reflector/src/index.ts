import { Address, xdr } from "@stellar/stellar-sdk";
import {
  ReadFailure, assertTestnet, guarded, judge, ledgerCloseTime, simulate, verifyContract,
  type OracleRpc, type PriceResult, type ReadOptions,
} from "./core.ts";

export type { FailureStatus, OracleRpc, PriceFailure, PriceOk, PriceResult, ReadOptions } from "./core.ts";

/** SEP-40 asset: a symbol for external markets, or a token contract address. */
export type ReflectorAsset = { readonly other: string } | { readonly stellar: string };

export interface ReflectorFeedConfig {
  readonly source: string;
  readonly contractId: string;
  readonly wasmHash: string;
  readonly base: ReflectorAsset;
  readonly decimals: number;
  readonly resolutionSeconds: number;
  readonly maxAgeSeconds: number;
}

// Pinned from testnet reads; see docs/preflight/oracles.json. The contracts are upgradeable by their admin,
// so a new wasm hash must be re-reviewed before it is pinned.
const WASM_HASH = "25fc306065cbb9b05461db78ec259802cb916053ba5b3ab911b0a72dd1a81439";
const common = { wasmHash: WASM_HASH, decimals: 14, resolutionSeconds: 300, maxAgeSeconds: 900 } as const;

export const REFLECTOR_TESTNET = {
  externalMarkets: {
    ...common,
    source: "reflector-testnet-external",
    contractId: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
    base: { other: "USD" },
  },
  fiat: {
    ...common,
    source: "reflector-testnet-fiat",
    contractId: "CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W",
    base: { other: "USD" },
  },
  /** Prices Stellar mainnet DEX assets; quoted in mainnet-issuer USDC, not in USD. */
  stellarDex: {
    ...common,
    source: "reflector-testnet-stellar-dex",
    contractId: "CAVLP5DH2GJPZMVO7IJY4CVOD5MWEFTJFVPD2YY2FQXOQHRGHK4D6HLP",
    base: { stellar: "CA2E53VHFZ6YSWQIEIPBXJQGT6VW3VKWWZO555XKRQXYJ63GEBJJGHY7" },
  },
} as const satisfies Record<string, ReflectorFeedConfig>;

export const assetLabel = (asset: ReflectorAsset): string => ("other" in asset ? asset.other : asset.stellar);

export function assetToScVal(asset: ReflectorAsset): xdr.ScVal {
  return "other" in asset
    ? xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(asset.other)])
    : xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), new Address(asset.stellar).toScVal()]);
}

function sameAsset(decoded: unknown, asset: ReflectorAsset): boolean {
  return (
    Array.isArray(decoded) &&
    decoded[0] === ("other" in asset ? "Other" : "Stellar") &&
    decoded[1] === assetLabel(asset)
  );
}

/** Reads the latest price of `asset` in the contract's base asset. */
export function readReflectorPrice(
  server: OracleRpc,
  config: ReflectorFeedConfig,
  asset: ReflectorAsset,
  options: ReadOptions = {},
): Promise<PriceResult> {
  const pair = `${assetLabel(asset)}/${assetLabel(config.base)}`;
  return guarded(config.source, pair, options, async (observedTime) => {
    // The contract answers a constant 1 for its own base asset, which is not a market observation.
    if (assetLabel(asset) === assetLabel(config.base)) throw new ReadFailure("INVALID", "BASE_ASSET_HAS_NO_FEED");
    await assertTestnet(server);
    await verifyContract(server, config.contractId, config.wasmHash);
    const [base, decimals, resolution] = await Promise.all(
      ["base", "decimals", "resolution"].map((m) => simulate(server, config.contractId, m, [])),
    );
    if (!sameAsset(base?.value, config.base)) throw new ReadFailure("INVALID", "BASE_ASSET_MISMATCH");
    if (decimals?.value !== config.decimals) throw new ReadFailure("INVALID", "DECIMALS_MISMATCH");
    if (resolution?.value !== config.resolutionSeconds) throw new ReadFailure("INVALID", "RESOLUTION_MISMATCH");
    const closeTime = await ledgerCloseTime(server);
    const last = await simulate(server, config.contractId, "lastprice", [assetToScVal(asset)]);
    // Option::None: unsupported asset, or no record for it.
    if (last.value === null || last.value === undefined) throw new ReadFailure("MISSING", "NO_PRICE", last.ledger);
    const record = last.value as { price?: unknown; timestamp?: unknown };
    return judge(
      { price: record.price, timestamp: record.timestamp },
      {
        source: config.source, pair, decimals: config.decimals, maxAgeSeconds: config.maxAgeSeconds,
        observedTime, closeTime, ledger: last.ledger, digest: last.digest,
      },
    );
  });
}
