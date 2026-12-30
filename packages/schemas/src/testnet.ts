/**
 * The release payment router and account factory on testnet, from tests/fixtures/recorded/payment-router-deployment.json. The server starts
 * payments only with these and after the chain shows the same code; the screens pin the same values.
 */
export const TESTNET_PAYMENTS = {
  router: "CDVUC5SFCTQHSW5JDP5UN654254X4PRBALKXG67NPQ77TZ44LU6RRE6G",
  routerWasmHash: "734fb6461c98d83e88a72aae0bd7ee5fc9bac6adb2441bd71d92c5a673417b23",
  accountFactory: "CAE7XZX4IBNVPJMWSL3HTUCN6HS4HF72CUQX6PMOTVIAFWUAZYD7VLYE",
  factoryWasmHash: "24a3dd6436cbc92c53b36788831ab43ff42c9c9b67a27b2bbc1abd0f1a612081",
  feeRecipient: "GCX47465Z2S2V32NIJX7BGWYOAGVR25URYDU3U6F6LPZKWLCJ2G77T7H",
} as const;

/**
 * The reviewed code of the contracts of a group that holds USDC, XLM or both, as uploaded to testnet. Each group has its
 * own contracts, so only their code is fixed. The screens sign only for these three, and the server starts groups from
 * them unless ASSET_GROUP_WASM_HASHES names others.
 */
export const TESTNET_ASSET_GROUPS: { mandateWasmHash: string; authorityWasmHash: string; vaultWasmHash: string } = {
  mandateWasmHash: "903dfc8c51d7e03bed603211ae5f9d257603ba2b9830a66a0f2473e758ff2260",
  authorityWasmHash: "0919ad7a8311d6f936fcc24caf932a215a89b67cc00298aedb21d220b1281c8b",
  vaultWasmHash: "b3f966bf73fb386a7dc6656497fc8efc0b8ecaf3698851155451cf7e82d39366",
};

export function releasedAssetGroups(released = TESTNET_ASSET_GROUPS): { mandate: string; authority: string; vault: string } | null {
  const [mandate, authority, vault] = [released.mandateWasmHash, released.authorityWasmHash, released.vaultWasmHash];
  return [mandate, authority, vault].every((h) => /^[0-9a-f]{64}$/.test(h)) ? { mandate, authority, vault } : null;
}
