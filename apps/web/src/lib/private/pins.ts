/** What this build will talk to. Taken from privacy/artifacts/manifest.json (a test keeps them equal), never from the server. */
import { TESTNET_ASSET_GROUPS } from "@sync-stellar/schemas";

export const ARTIFACTS = {
  wasm: { name: "private_prover_bg.wasm", sha256: "a6e1fb4905cb855796eb029171d2756bf995fc108f84813135e3b6c111ad3970", bytes: 1040862 },
  provingKey: { name: "transact.pk", sha256: "ee8a14bff4ce4d2e7de695b68c2f6097c0d1f331cd0080d79befed6f086d712c", bytes: 12433584 },
  verifyingKey: { name: "transact.vk.json", sha256: "33750f749b921c49e131b67124454d0bf3de22b2b9f4e53da21c9d98c27afaf8", bytes: 3232 },
} as const;
/** The prover's JavaScript is built into the worker; the build refuses a file that differs from this. */
export const PROVER_GLUE_SHA256 = "e054a1a6b58b02298f8b1c5445cda51d88cfa77003a54ad96506ffc77e512721";
export const POOL_WASM_SHA256 = "11c0f09fb887cdc658f99c1965c84f03a7be5901d7522a249c1d64b3ea1d5a0b";
/** The folder the prover's files are served from: a new key gets a new address, so a cached one is never taken for it. */
export const ARTIFACTS_PATH = `/private-artifacts/${ARTIFACTS.provingKey.sha256.slice(0, 16)}`;

export const ASSETS = [
  { id: 1, symbol: "XLM", contract: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" },
  { id: 2, symbol: "TEST_DOLLAR", contract: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU" },
] as const;
export type AssetId = 1 | 2;

/** The one Blend test pool a one-time address may lend in, and the code it must run (a test keeps them equal to the list). */
export const LENDING = {
  pool: "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW",
  codeHash: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
} as const;

/** packages/identity/src/config.ts: the smart account and passkey verifier every member's account runs on testnet. */
export const ACCOUNT_WASM_SHA256 = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
export const GROUP_CODE = TESTNET_ASSET_GROUPS;
