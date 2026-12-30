/**
 * Testnet-only CCTP V2 routes to and from Stellar testnet. The source chains are in chains.ts; the Stellar hashes
 * below were read from the chain on 2026-12-23 (TESTNET_READ). A difference disables the route.
 */
import { chainOf } from "./chains.ts";

export const IRIS_SANDBOX = "https://iris-api-sandbox.circle.com";
export const STANDARD_FINALITY = 2000;

/** The first chain the app had. Every chain is in chains.ts. */
export const ARC = { ...chainOf(26), rpcUrl: chainOf(26).rpcUrls[0] };

export const STELLAR = {
  domain: 27,
  forwarder: "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ",
  tokenMessengerMinter: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
  messageTransmitter: "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY",
  usdc: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  usdcAsset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
} as const;

export const WASM_PINS = [
  { name: "forwarder", address: STELLAR.forwarder, wasmHash: "caa4d100b5d102c07db3ff08d4c53f1f89562e8bbbf45e8bab593b1d99c1dec5" },
  { name: "tokenMessengerMinter", address: STELLAR.tokenMessengerMinter, wasmHash: "a04c09f4bf064cfafb7e4e931752de15a216af1d59373bdd9d53908e7d29a9fe" },
  { name: "messageTransmitter", address: STELLAR.messageTransmitter, wasmHash: "8927f7389410044b35b1d3d0d7d42ea4ed0677dea18cb1bd89be4a980566c614" },
] as const;
