/**
 * Testnet identity of the developer-managed DeFindex vault. The wasm is upstream's, unchanged and referenced by hash:
 * github.com/defindex-io/stellar-contracts @ 7addd6f659b1cb53fcac2f605a51a00007f65645, public/testnet.contracts.json
 * (GPL-3.0 per the workspace `license` field; the repository has no LICENSE file; source-to-wasm correspondence was
 * not rebuilt). The factory is upstream's official testnet factory. The vault and strategy instances are ours and
 * their manager, emergency, rebalance, fee-receiver and keeper roles are one developer key that is not an agent key.
 * Any difference seen on chain disables the adapter.
 */
import { testnetDescriptor } from "@sync-stellar/domain";
import type { PluginManifest } from "@sync-stellar/plugin-sdk";

export const PLUGIN_ID = "defindex";
export const MANAGEMENT = "developer-managed" as const;

export const CIRCLE_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const CIRCLE_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const MANAGER = "GD2QR4J6TDAS6CETMLFEGSHROUS4J3UTGNSPQNEQZKTKFH7W4XMQ7LCP";

export const FACTORY = {
  address: "CDSCWE4GLNBYYTES2OCYDFQA2LLY4RBIAX6ZI32VSUXD7GO6HRPO4A32",
  wasmHash: "baba1e5e12e7f83b49f6f2b6b17f7bc672e38c08dca74f77d66d569c522cfec8",
} as const;
export const VAULT = {
  address: "CAKIBBXB3I2YEZJJ32BLTMEPIPENHKB3QXT4RB4OT43MBYFJASESD4EH",
  wasmHash: "f345228dca59c6605789620e9ec62ff4847a0927c33dac7581a955fe746016be",
} as const;
export const STRATEGY = {
  address: "CC3HW5R3ENDI3JTUOIGOHQOOQ3C7JZZX3CCQCUTEJL5XZT2FJ7UEHKNX",
  wasmHash: "0b1f49e25e7863f06acbf5d18caf82c9ad4140a46521e209221a08aa8940a6a1",
} as const;
export const POOL = {
  address: "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW",
  wasmHash: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
} as const;

export const MANIFEST: PluginManifest = Object.freeze({
  pluginId: PLUGIN_ID,
  version: "0.1.0",
  networkId: testnetDescriptor("https://localhost").networkId,
  contracts: [
    { role: "factory", ...FACTORY },
    { role: "external-vault (developer-managed)", ...VAULT },
    { role: "strategy (developer-managed)", ...STRATEGY },
    { role: "blend-pool", ...POOL },
    { role: "base:USDC", address: CIRCLE_USDC, wasmHash: null },
  ],
  actions: ["ENTER", "EXIT"],
  evidence: "TESTNET_LIVE",
});
