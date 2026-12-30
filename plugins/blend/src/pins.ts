/**
 * Testnet-only identity of the one supported Blend V2 pool. Source: docs/preflight/blend.{md,json} (TESTNET_READ,
 * 2026-12-22). Upstream: github.com/blend-capital/blend-contracts-v2 @ 0bf9b74d22affa230554c0422d29936011c61e75.
 * Any difference seen on chain disables the adapter.
 */
import type { Dependency, ExposureReport, Health, PluginManifest } from "@sync-stellar/plugin-sdk";
import { testnetDescriptor } from "@sync-stellar/domain";

export const BLEND_POOL = {
  address: "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW",
  wasmHash: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
  admin: "GCL4PUHEJX3ZCPTYB6RKPYK5NQDCGXVRATGX37MMH2MWA23KQEIHTKU5",
} as const;

export const BLEND_FACTORY = {
  address: "CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6",
  wasmHash: "31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9",
} as const;

export const BLEND_BACKSTOP = {
  address: "CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA",
  wasmHash: "c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2",
} as const;

/** Blend price-mock WASM: whoever holds the key sets the prices. */
export const BLEND_ORACLE = {
  address: "CCBTMXJW4BCEX2YCCOHQ5RX2C5CS6U4FZAYXFAL7LCB7GSAIHYVW4QLE",
  wasmHash: "66c0b87b5eb481be594175d59e66ec9a9ac8945be0fec4e09f6c28bf7a1708be",
  decimals: 7,
} as const;

/** Circle testnet USDC. Blend's own test USDC has the same symbol and is a different token. */
export const CIRCLE_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/** The pool's reserve list, in reserve-index order. Every entry is a Stellar Asset Contract with 7 decimals. */
export const BLEND_RESERVES = [
  { address: XLM, asset: "native" },
  { address: CIRCLE_USDC, asset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" },
  { address: "CC72F57YTPX76HAA64JQOEGHQAPSADQWSY5DWVBR66JINPFDLNCQYHIC", asset: "CETES:GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4" },
  { address: "CCKA3OUWLZPX3YT335UNHIFMKSYA37M66VKGD5XZOX4BA4IKTYP4WBEE", asset: "TESOURO:GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4" },
] as const;

/** A pool factory and the backstop its pools are held to. A pool belongs to the one factory that made it. */
export interface BlendDeployment {
  readonly factory: { readonly address: string; readonly wasmHash: string };
  readonly backstop: { readonly address: string; readonly wasmHash: string };
}
export const BLEND_V2: BlendDeployment = { factory: BLEND_FACTORY, backstop: BLEND_BACKSTOP };
/** Blend's second test deployment: the same code at other addresses, with its own backstop. */
export const BLEND_V21: BlendDeployment = {
  factory: { address: "CBZXXYZKUENGUY3BZMA57Z4IZSV2DFT32NDXIHCGCG76677HPWSJ73PS", wasmHash: BLEND_FACTORY.wasmHash },
  backstop: { address: "CBGSFY6NR5TSCQJH5EGVMCFTHLZBCAO7YPIW426WSD46V3TESPA3U6DI", wasmHash: BLEND_BACKSTOP.wasmHash },
};
export const BLEND_DEPLOYMENTS: readonly BlendDeployment[] = [BLEND_V2, BLEND_V21];

export const EURC_TEST = "CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ";
const BLEND_ISSUER = "GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56";

/** One lending pool Sync has read: what it must still look like, coin by coin, for new money to go in. */
export interface LendingPoolPin {
  readonly address: string;
  readonly name: string;
  readonly deployment: BlendDeployment;
  readonly admin: string;
  readonly oracle: { readonly address: string; readonly wasmHash: string };
  /** OPERATOR_SET: somebody types the prices. TEST_FEED: a public test feed through a contract nobody can change. */
  readonly priceControl: "OPERATOR_SET" | "TEST_FEED";
  /** Every coin the pool lends, in reserve-index order. A supplier's money depends on all of them. */
  readonly reserves: readonly { readonly address: string; readonly asset: string }[];
  /** The coins a group may lend into it through Sync. */
  readonly coins: readonly string[];
  /** Made by Sync, with Sync's key as its admin. */
  readonly ours: boolean;
  readonly reviewedOn: string;
}

export const MAIN_POOL: LendingPoolPin = {
  address: BLEND_POOL.address, name: "Blend lending pool", deployment: BLEND_V2, admin: BLEND_POOL.admin, oracle: BLEND_ORACLE,
  priceControl: "OPERATOR_SET", reserves: BLEND_RESERVES, coins: BLEND_RESERVES.map((r) => r.address as string), ours: false,
  reviewedOn: "2026-12-22",
};
/** "Testnet v2.1" of Blend's own interface. Takes XLM; its dollar is Blend's test coin, which no group holds. */
export const SECOND_POOL: LendingPoolPin = {
  address: "CB3447A446DY3USGWPIDXTNQHF5EX24XDQA2EN6TAZP62JTPBTNOA52Q", name: "Second Blend lending pool", deployment: BLEND_V21,
  admin: "CCYSZJGLSDHUBNCOEGVXABONCFGYPTRJN2RH2GVWDSPP7E5HARMBCDJW",
  oracle: { address: "CAZOKR2Y5E2OSWSIBRVZMJ47RUTQPIGVWSAQ2UISGAVC46XKPGDG5PKI", wasmHash: BLEND_ORACLE.wasmHash },
  priceControl: "OPERATOR_SET",
  reserves: [
    { address: XLM, asset: "native" },
    { address: "CAZAQB3D7KSLSNOSQKYD2V4JP5V2Y3B4RDJZRLBFCCIXDCTE3WHSY3UE", asset: `wETH:${BLEND_ISSUER}` },
    { address: "CAP5AMC2OHNVREO66DFIN6DHJMPOBAJ2KCDDIMFBR7WWJH5RZBFM3UEI", asset: `wBTC:${BLEND_ISSUER}` },
    { address: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU", asset: `USDC:${BLEND_ISSUER}` },
  ],
  coins: [XLM], ours: false, reviewedOn: "2026-12-30",
};
/** Made by scripts/live/second-pool-setup.ts (evidence/second-pool/pool-setup.json). */
export const OWN_POOL: LendingPoolPin = {
  address: "CDGXURJ3RCHLYM2RSZGKQQQ52Y2BRXDZZCWLYJEUDVC2S3BE323RNMEK", name: "Sync's own test pool", deployment: BLEND_V21,
  admin: "GBUK5FUJMNQZ2IE4VPYRB7UN444LZOIONKKW6YDGEA6BDK5XPG72ES3T",
  oracle: { address: "CAM4JCNYO7INIEGEY3X57JEK7BTQNN5SBQTROYWEXQUGJYNWUFDUUEXB", wasmHash: "01fb70e8ca9286fe245ba118e9831f2c4738f782dce8e7ff1168e024aee02307" },
  priceControl: "TEST_FEED",
  reserves: [
    { address: XLM, asset: "native" },
    { address: CIRCLE_USDC, asset: BLEND_RESERVES[1].asset },
    { address: EURC_TEST, asset: "EURC:GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO" },
  ],
  coins: [CIRCLE_USDC, EURC_TEST], ours: true, reviewedOn: "2026-12-30",
};
/** The first is the one older records and screens mean by "the pool". */
export const LENDING_POOLS: readonly LendingPoolPin[] = [MAIN_POOL, SECOND_POOL, OWN_POOL];
export const lendingPool = (address: string): LendingPoolPin | undefined => LENDING_POOLS.find((p) => p.address === address);

export const PLUGIN_ID = "blend";
/** Day the pinned pool identity was read and reviewed on testnet (see header). */
export const BLEND_REVIEWED_ON = "2026-12-22" as const;

export const TRUST = Object.freeze({
  priceControl: "OPERATOR_SET",
  caveat: "testnet pool with operator-set prices",
  oracleOperatorVerified: false,
} as const);

export const MANIFEST: PluginManifest = Object.freeze({
  pluginId: PLUGIN_ID,
  version: "0.1.0",
  networkId: testnetDescriptor("https://localhost").networkId,
  contracts: [
    { role: "pool", address: BLEND_POOL.address, wasmHash: BLEND_POOL.wasmHash },
    { role: "pool-factory", address: BLEND_FACTORY.address, wasmHash: BLEND_FACTORY.wasmHash },
    { role: "backstop", address: BLEND_BACKSTOP.address, wasmHash: BLEND_BACKSTOP.wasmHash },
    { role: "pool-oracle", address: BLEND_ORACLE.address, wasmHash: BLEND_ORACLE.wasmHash },
    ...BLEND_RESERVES.map((r) => ({ role: `reserve:${r.asset.split(":")[0]!}`, address: r.address, wasmHash: null })),
  ],
  actions: ["SUPPLY", "WITHDRAW", "SUPPLY_COLLATERAL", "WITHDRAW_COLLATERAL", "BORROW", "REPAY"],
  evidence: "TESTNET_READ",
});

/** Every issuer whose asset the pool lends or takes as collateral: a supplier's money depends on all of them. */
const ISSUERS = [...new Set(BLEND_RESERVES.flatMap((r) => r.asset.split(":").slice(1)))].sort();

/**
 * What a position in the pool depends on, for the counterparty graph. Nothing sits underneath the pool itself. When the
 * probe did not find the pinned identity, the composition is unknown, which blocks new positions.
 */
export function exposureReport(health: Health): ExposureReport {
  const dependencies: Dependency[] = [
    { kind: "PROTOCOL", id: PLUGIN_ID },
    { kind: "ORACLE", id: BLEND_ORACLE.address },
    { kind: "ADMIN", id: BLEND_POOL.admin },
    { kind: "CODE", id: BLEND_POOL.wasmHash },
    ...ISSUERS.map((id) => ({ kind: "ASSET_ISSUER" as const, id })),
  ];
  return {
    node: BLEND_POOL.address, kind: "POOL", dependencies,
    underlying: health.pluginId === PLUGIN_ID && health.status === "ENABLED" ? [] : null,
  };
}
