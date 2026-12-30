/**
 * OUR OWN testnet copy of Spectra Core, not a Spectra deployment and not endorsed by Spectra. Built from
 * github.com/perspectivefi/spectra-core-stellar-public @ fae56aa0c4ad6d990be2af6783c748db0e8f2fa8 (BUSL-1.1,
 * testnet only) by tests/integration/spectra/build-upstream.sh. Every order in it is placed by us: its prices
 * and rates are DEVELOPER-CONTROLLED and are never a market rate. Evidence: evidence/P10.
 */
import type { PluginManifest } from "@sync-stellar/plugin-sdk";
import { testnetDescriptor } from "@sync-stellar/domain";

export const PLUGIN_ID = "spectra";
export const SPECTRA_COMMIT = "fae56aa0c4ad6d990be2af6783c748db0e8f2fa8";
export const LIQUIDITY_LABEL = "DEVELOPER_CONTROLLED" as const;
/** Admin of every contract below (our disposable testnet key): it can pause and upgrade them. */
export const DEVELOPER_ADMIN = "GBSFRI4FZOR7PID45SKN3WTPMY6GBAPS35F3EEYXMRUHSDMQCISNXLJK";

export const CIRCLE_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const CIRCLE_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const BLEND_POOL = {
  address: "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW",
  wasmHash: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
} as const;

export interface Pinned { readonly address: string; readonly wasmHash: string }
export interface Market {
  readonly id: "short" | "long";
  readonly pt: Pinned;
  readonly yt: Pinned;
  readonly venue: Pinned;
  readonly maturity: bigint;
  /** The account the venue answers to. On this deployment it is a developer account, not the group vault. */
  readonly vault: string;
}

export const REGISTRY: Pinned = { address: "CCTB76ZU35JBKT3M7WZLUC235MMCTGDTWERQSHYZXGSDZAN7A7RYMQB5", wasmHash: "869d89584df090ebd784e6755f977da74031476e1b45c1802137f8b3f68c91c2" };
export const FACTORY: Pinned = { address: "CBM5LRUJMSGG7OULMIAPOOZNZHSHB5TNNVS66V6A7QMBGBI45ASW3EWW", wasmHash: "6066bc3eb226e0035a4579ae1c25a28d4f177ff46619a0ca7fd7d8bdf4528275" };
export const ENGINE: Pinned = { address: "CCZ3Z5Z6XJZOBNH7UJFDZ5AO5AFBWVDCVRK2DDCX7UGH7UGNPQC4G7KA", wasmHash: "1b496fe1e4f1bbf8bb11a39d4ef484ffaaf5bfc693f84f8752549ed2d0157cce" };
export const WRAPPER: Pinned = { address: "CB2LNX2CGNTLZMJXJAVNEFUBN2NV77ZCPDESHSPNG2JWC6PYBLLUGUKA", wasmHash: "724f997d9fe10e4560c315891b21f80ffa626a1fe4570bfb70bab8bcdc34f333" };
export const ENGINE_FEE_RATE = 10_000_000_000_000_000n;

export const MARKETS: readonly Market[] = [
  {
    id: "short",
    pt: { address: "CB4SWOJ7GBG65SKETB2N25VR2RMFIVKKVF6TMCMLEHSDYEWEF3JEWJZT", wasmHash: "0918588ef63ee3a5fbb6b181bd27e54da8d87ada525f295f2e42ecb57616e5b1" },
    yt: { address: "CAT4NXJSPA64YFN6ZAK27KUPD4TN2HGETSA4LJBYE2RO5YQLETKWCDAY", wasmHash: "39507a30043e413d8d7865205a20dbcbf9c52644a82c340fd7ba45bb8f1176f3" },
    venue: { address: "CD5L7WOBCQ54VIEU7ZNFQY6HUZRV7BH26PT674IWWZKM22NOIL2S4AGY", wasmHash: "2833acbc8ffe5894d2782e50cebdb3dbd5f71693047730d72714eff073fb5911" },
    maturity: 1797984472n,
    vault: "GDTDGP3467EOCMXOBDG3Y7TZJCDOIPCD6QC2P2ZTN7QB47EMYQHWMHT2",
  },
  {
    id: "long",
    pt: { address: "CDTKOA3LVSRM4Y4UDAFEGGYHVU7HVR6PPK6JCGTKC2T677XMMPRWRF2Y", wasmHash: "0918588ef63ee3a5fbb6b181bd27e54da8d87ada525f295f2e42ecb57616e5b1" },
    yt: { address: "CBGW6WBEPV3Z5BNNARU43OSD5YMQXQRY4Y4KEQMDLUKMFHNGJ572OM2M", wasmHash: "39507a30043e413d8d7865205a20dbcbf9c52644a82c340fd7ba45bb8f1176f3" },
    venue: { address: "CATOLCHHJ3RJC27GQGDXQLLK3WMPFLVN7QS6K6VHI3KTRVGRD24WUBCY", wasmHash: "2833acbc8ffe5894d2782e50cebdb3dbd5f71693047730d72714eff073fb5911" },
    maturity: 1800573792n,
    vault: "GDTDGP3467EOCMXOBDG3Y7TZJCDOIPCD6QC2P2ZTN7QB47EMYQHWMHT2",
  },
];

export const MANIFEST: PluginManifest = Object.freeze({
  pluginId: PLUGIN_ID,
  version: "0.1.0",
  networkId: testnetDescriptor("https://localhost").networkId,
  contracts: [
    { role: "registry", ...REGISTRY },
    { role: "factory", ...FACTORY },
    { role: "limit-order-engine", ...ENGINE },
    { role: "ibt-wrapper", ...WRAPPER },
    { role: "blend-pool", ...BLEND_POOL },
    { role: "base:USDC", address: CIRCLE_USDC, wasmHash: null },
    ...MARKETS.flatMap((m) => [
      { role: `pt:${m.id}`, ...m.pt },
      { role: `yt:${m.id}`, ...m.yt },
      { role: `venue:${m.id}`, ...m.venue },
    ]),
  ],
  /** The venue's two actions. YT is never an action. */
  actions: ["ENTER", "EXIT"],
  evidence: "TESTNET_LIVE",
});
