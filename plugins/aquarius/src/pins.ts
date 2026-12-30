/**
 * Testnet-only identity of the single Aquarius concentrated XLM/USDC pool that may be read for swaps.
 * Every value here was read from testnet on 2026-12-24; see fixtures/testnet-read.json for the recorded read.
 *
 * The pool has no fixed wasm hash. Its instance executable is an external reference to the ConfigStorage
 * contract, which maps the active release to a code hash. Both the reference and the active code hash are pinned,
 * and a pending release or any difference disables the route. The pool is still untrusted: it can be changed by
 * its admin without notice, so every swap is built with explicit bounds and checks on both sides of the price.
 */
import type { PluginManifest } from "@sync-stellar/plugin-sdk";
import { testnetDescriptor } from "@sync-stellar/domain";

export const PLUGIN_ID = "aquarius";
/** Day the pinned pool identity was read and reviewed on testnet (see header). */
export const AQUARIUS_REVIEWED_ON = "2026-12-24" as const;

export const AQUARIUS_POOL = "CAQ2BULFOKLF6676LGFYRZ6RQK2QCCHZOW5K7UJEXZOJ5RGECDUAITGL";
/** ConfigStorage: owns the external reference and the active release map. */
export const CODE_OWNER = "CDD3G6M2JSJLXBYLY4N6WLWVU2LB5UGPSKFO5ZV4M6BMYQY555Q6FA46";
export const CONFIG_CONTRACT = CODE_OWNER;
export const CODE_TAG = "amm.concentrated";

export const CONFIG_WASM_HASH = "54b9edb520116473fc1b6f33e9775259aae1f4fb4f092c7980fee007a510e24e";
export const RELEASE_NUMBER = 5;
export const CONCENTRATED_RELEASE_HASH = "9d0df191ce4e20e511aeec7e9d64f7570ae0220f39db1158857b7de7689173ff";

export const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/** Pool token order is sorted by contract id: token 0 is USDC, token 1 is XLM. */
export const TOKEN0 = USDC;
export const TOKEN1 = XLM;
export const DECIMALS = [7, 7] as const;
export const SYMBOLS = ["USDC", "native"] as const;
export const FEE_BPS = 30;
export const TICK_SPACING = 60;
export const POOL_VERSION = 230;

export const PLUGIN_NETWORK_ID = testnetDescriptor("https://localhost").networkId;

export const MANIFEST: PluginManifest = Object.freeze({
  pluginId: PLUGIN_ID,
  version: "0.1.0",
  networkId: PLUGIN_NETWORK_ID,
  contracts: [
    { role: "pool", address: AQUARIUS_POOL, wasmHash: CONCENTRATED_RELEASE_HASH },
    { role: "code-owner", address: CONFIG_CONTRACT, wasmHash: CONFIG_WASM_HASH },
    { role: "token0:USDC", address: USDC, wasmHash: null },
    { role: "token1:XLM", address: XLM, wasmHash: null },
  ],
  actions: ["SWAP"],
  evidence: "TESTNET_READ",
});
