/**
 * Testnet-only CCTP V2 route: Arc testnet -> Stellar testnet. Addresses from docs/preflight/cctp.json; every
 * hash below was read from the chain on 2026-12-23 (TESTNET_READ). A difference disables the route.
 */
export const IRIS_SANDBOX = "https://iris-api-sandbox.circle.com";
export const STANDARD_FINALITY = 2000;

export const ARC = {
  chainId: 5042002,
  domain: 26,
  rpcUrl: "https://rpc.testnet.arc.io",
  usdc: "0x3600000000000000000000000000000000000000",
  tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
  messageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275",
} as const;

export const STELLAR = {
  domain: 27,
  forwarder: "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ",
  tokenMessengerMinter: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
  messageTransmitter: "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY",
  usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  usdcAsset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
} as const;

/** keccak256 of runtime code. The proxies do not change when upgraded, so the implementation is pinned too. */
export const EVM_PINS = [
  { name: "usdc", address: ARC.usdc, codeHash: "0xc9987bd3af6b26a030951faa7eacc017b68343aeedf3ce5fe68f821c4b93939d", implementation: null, implementationCodeHash: null },
  { name: "tokenMessenger", address: ARC.tokenMessenger, codeHash: "0xd2c8d48075d832fb7d07f6db5545a1bee37fdf886325c441a8dd1cef4c9dae99",
    implementation: "0xf07c0ad13178a9ef5c3ffa0be69e0becd452bf6d", implementationCodeHash: "0xcc9566f7c5416ae59643261497ede6f4f8b0bc7589f25659add9a52a90bb16b9" },
  { name: "messageTransmitter", address: ARC.messageTransmitter, codeHash: "0xd2c8d48075d832fb7d07f6db5545a1bee37fdf886325c441a8dd1cef4c9dae99",
    implementation: "0xa849059bc1f6fff867ef77bed6fa874f77a62466", implementationCodeHash: "0x3b5d3d6b6036d5b0c88d727440fa7391d5ab0fb2c32ae68bea880589c5dbf578" },
] as const;

export const WASM_PINS = [
  { name: "forwarder", address: STELLAR.forwarder, wasmHash: "caa4d100b5d102c07db3ff08d4c53f1f89562e8bbbf45e8bab593b1d99c1dec5" },
  { name: "tokenMessengerMinter", address: STELLAR.tokenMessengerMinter, wasmHash: "a04c09f4bf064cfafb7e4e931752de15a216af1d59373bdd9d53908e7d29a9fe" },
  { name: "messageTransmitter", address: STELLAR.messageTransmitter, wasmHash: "8927f7389410044b35b1d3d0d7d42ea4ed0677dea18cb1bd89be4a980566c614" },
] as const;
