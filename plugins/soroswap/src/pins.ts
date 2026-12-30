/**
 * Testnet-only identity of the pinned Soroswap XLM / Circle USDC route and of the two price feeds that guard it.
 * Sources: docs/preflight/later-integrations.json and oracles.json, re-read 2026-12-23 (hashes unchanged).
 * Upstream: github.com/soroswap/core @ 2adfed2e30cdc37a9d783509be3f89c84b7a1186. Router called directly; no hosted API.
 * The testnet pool price is not a market price (about 3.9x the oracle on 2026-12-23).
 */
import type { PluginManifest } from "@sync-stellar/plugin-sdk";
import { testnetDescriptor } from "@sync-stellar/domain";

export interface Pinned {
  readonly address: string;
  readonly wasmHash: string;
}
/** One deployment of the Soroswap contracts for one base/receipt pair. */
export interface Route {
  readonly label: "official" | "developer-controlled";
  readonly router: Pinned;
  readonly factory: Pinned;
  readonly pair: Pinned;
  /** Base asset (spent on entry). */
  readonly base: string;
  /** Spot token (received on entry). */
  readonly receipt: string;
}

export const ROUTER_WASM_HASH = "4b95bbf9caec2c6e00c786f53c5f392c2fcdb8435ac0a862ab5e0645eb65824c";
export const FACTORY_WASM_HASH = "86285a9234d3f0d687eaf88efe8d5d72172b38c9a86624c9934c0cbf2aff2993";
export const PAIR_WASM_HASH = "8447525edd62f72ffaf52136358034657ea0511a8fec1cd0ebde649f86cca464";

export const CIRCLE_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

export const OFFICIAL_ROUTE: Route = Object.freeze({
  label: "official",
  router: { address: "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD", wasmHash: ROUTER_WASM_HASH },
  factory: { address: "CDP3HMUH6SMS3S7NPGNDJLULCOXXEPSHY4JKUKMBNQMATHDHWXRRJTBY", wasmHash: FACTORY_WASM_HASH },
  pair: { address: "CCBX3NZTCQLQFSPG7HBOKL4P2RVPOPVFHDNRTOSCCJWBTPL2GHEH7RQS", wasmHash: PAIR_WASM_HASH },
  base: CIRCLE_USDC,
  receipt: XLM,
});

/** The same feeds as plugins/oracle-reflector and oracle-chainlink, which a plugin may not import. */
export const REFLECTOR = {
  address: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
  wasmHash: "25fc306065cbb9b05461db78ec259802cb916053ba5b3ab911b0a72dd1a81439",
  base: "USDC",
  receipt: "XLM",
  maxAgeSecs: 900n,
} as const;
export const CHAINLINK = {
  address: "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4",
  wasmHash: "b64a1ccb7b8e7be002a13b698aecfc7632870c9aa888ddefb400ed9f900f4daa",
  base: "01a80ff216000332000000000000000000000000000000000000000000000000",
  receipt: "017be2f55a000332000000000000000000000000000000000000000000000000",
  decimals: 18,
  maxAgeSecs: 90_000n,
} as const;

/** The venue's fixed parameters, as deployed by scripts in tests/integration/soroswap. */
export const MAX_DIVERGENCE_BPS = 200;
export const MAX_SLIPPAGE_BPS = 100;
/** Vault action bits (contracts/common). */
export const ENTER = 64;
export const EXIT = 128;

export const PLUGIN_ID = "soroswap";

export const MANIFEST: PluginManifest = Object.freeze({
  pluginId: PLUGIN_ID,
  version: "0.1.0",
  networkId: testnetDescriptor("https://localhost").networkId,
  contracts: [
    { role: "router", address: OFFICIAL_ROUTE.router.address, wasmHash: ROUTER_WASM_HASH },
    { role: "factory", address: OFFICIAL_ROUTE.factory.address, wasmHash: FACTORY_WASM_HASH },
    { role: "pair", address: OFFICIAL_ROUTE.pair.address, wasmHash: PAIR_WASM_HASH },
    { role: "oracle-reflector", address: REFLECTOR.address, wasmHash: REFLECTOR.wasmHash },
    { role: "oracle-chainlink", address: CHAINLINK.address, wasmHash: CHAINLINK.wasmHash },
    { role: "base:USDC", address: CIRCLE_USDC, wasmHash: null },
    { role: "receipt:XLM", address: XLM, wasmHash: null },
  ],
  actions: ["ENTER", "EXIT"],
  evidence: "TESTNET_LIVE",
});
