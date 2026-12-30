/**
 * Pinned mainnet oracle contracts, RPC addresses, asset contracts, and fixed HTTPS host allowlist.
 * Observed read-only on Stellar mainnet on 2026-12-25.
 * A changed WASM hash stops that feed until re-reviewed and re-pinned here. The owner's confirmation of each address is
 * recorded in one place, packages/registry/src/known-coins.ts; a test holds these pins to that list.
 */

export type MainnetDataClass = "MAINNET_READ";

export const MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

export const MAINNET_RPCS = Object.freeze([
  "https://mainnet.sorobanrpc.com",
  "https://rpc.lightsail.network",
] as const);

export const TESTNET_RPC = "https://soroban-testnet.stellar.org";

export const MAINNET_RPC_HOSTS: ReadonlySet<string> = new Set(MAINNET_RPCS.map((url) => new URL(url).hostname));

/** Every page the collector may fetch. The chain nodes have their own list above. */
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  "horizon.stellar.org",
  "api.alternative.me",
  "dashboard.stellar.org",
  "status.stellar.org",
  "circle.com",
]);

export const MAINNET_ASSETS = Object.freeze({
  XLM: Object.freeze({
    coinId: "stellar:native",
    code: "XLM",
    issuer: null as string | null,
    contract: "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
  }),
  USDC: Object.freeze({
    coinId: "stellar:USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    code: "USDC",
    issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    contract: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
  }),
});

export const REFLECTOR_MAINNET = Object.freeze({
  source: "reflector-mainnet-cex",
  contractId: "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN",
  wasmHash: "25fc306065cbb9b05461db78ec259802cb916053ba5b3ab911b0a72dd1a81439",
  base: Object.freeze({ other: "USD" }),
  decimals: 14,
  resolutionSeconds: 300,
  maxAgeSeconds: 900,
});

export const REDSTONE_SEP40_MAINNET = Object.freeze({
  source: "redstone-mainnet-sep40",
  contractId: "CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF",
  wasmHash: "5700be217a7b5d91324bdc529fd1e8047c275647c9c576aaa5a2ca46f64fd04a",
  base: Object.freeze({ other: "USD" }),
  decimals: 8,
  resolutionSeconds: 43_200,
  maxAgeSeconds: 90_000,
});

export interface RedStoneFeedPin {
  readonly source: string;
  readonly pair: string;
  readonly coinId: string;
  readonly contractId: string;
  readonly wasmHash: string;
  readonly adapterId: string;
  readonly adapterWasmHash: string;
  readonly decimals: number;
  readonly maxAgeSeconds: number;
}

const REDSTONE_FEED_WASM = "3e464b6dda26a8d5b0bf13d2cb7781a6142bf2c2e4b64edcba093911fa16df5c";
const REDSTONE_ADAPTER_ID = "CA526Y2NQWGWVVQ7RFFPGAZMU66PSYJ3UC2MTVAV4ZU7OM5BOPHDXUSG";
const REDSTONE_ADAPTER_WASM = "f0ccdffc29931abed6d77eef359450b183584103a3665be1f080f5f712b1542e";

export const REDSTONE_FEEDS_MAINNET: Readonly<Record<"BTC" | "ETH", RedStoneFeedPin>> = Object.freeze({
  BTC: Object.freeze({
    source: "redstone-mainnet-feed",
    pair: "BTC/USD",
    coinId: "bitcoin:native",
    contractId: "CBLEPHLNPTCW3DY2NF5BYCZVECIP2K6YWBA3JDTU3HMQV6AKXB5GKTXA",
    wasmHash: REDSTONE_FEED_WASM,
    adapterId: REDSTONE_ADAPTER_ID,
    adapterWasmHash: REDSTONE_ADAPTER_WASM,
    decimals: 8,
    maxAgeSeconds: 90_000,
  }),
  ETH: Object.freeze({
    source: "redstone-mainnet-feed",
    pair: "ETH/USD",
    coinId: "ethereum:native",
    contractId: "CBC3S2VH7CM3DLGC62QXM4UD4YKCQULRLENAEEO7ZZ6U4OMZIQ5B777O",
    wasmHash: REDSTONE_FEED_WASM,
    adapterId: REDSTONE_ADAPTER_ID,
    adapterWasmHash: REDSTONE_ADAPTER_WASM,
    decimals: 8,
    maxAgeSeconds: 90_000,
  }),
});

export interface ChainlinkFeedPin {
  readonly source: string;
  readonly pair: string;
  readonly coinId: string;
  readonly proxyId: string;
  readonly proxyWasmHash: string;
  readonly cacheId: string;
  readonly cacheWasmHash: string;
  readonly feedId: string;
  readonly decimals: number;
  readonly maxAgeSeconds: number;
}

const CHAINLINK_COMMON = {
  source: "chainlink-mainnet",
  proxyId: "CDQBHEUGLDHMSUHG4IH33RJBUTMNCZOT4JIAQR4WZFRDZW6DR6S32ZLZ",
  proxyWasmHash: "b64a1ccb7b8e7be002a13b698aecfc7632870c9aa888ddefb400ed9f900f4daa",
  cacheId: "CAAFKBE6AMTERARISMMT4TCC4UGNO35XCKQNC5XVLL5WY5GRWXH6AMIO",
  cacheWasmHash: "59ccbf5a2ef2abbb6449b73448d5559549b2c20ea3f9d8d665a25d24fdc9bdbf",
  decimals: 18,
  maxAgeSeconds: 90_000,
} as const;

export const CHAINLINK_FEEDS_MAINNET: Readonly<Record<"XLM" | "USDC", ChainlinkFeedPin>> = Object.freeze({
  XLM: Object.freeze({
    ...CHAINLINK_COMMON,
    pair: "XLM/USD",
    coinId: "stellar:native",
    feedId: "017be2f55a000332000000000000000000000000000000000000000000000000",
  }),
  USDC: Object.freeze({
    ...CHAINLINK_COMMON,
    pair: "USDC/USD",
    coinId: MAINNET_ASSETS.USDC.coinId,
    feedId: "01a80ff216000332000000000000000000000000000000000000000000000000",
  }),
});

/** Reviewed Blend V2 testnet pool and backstop pins (matching plugins/blend/src/pins.ts). */
export const BLEND_TESTNET_PIN = Object.freeze({
  pool: "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW",
  poolWasmHash: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
  backstop: "CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA",
  backstopWasmHash: "c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2",
  coins: Object.freeze([
    "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC", // XLM
    "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", // Circle testnet USDC
  ] as const),
});
