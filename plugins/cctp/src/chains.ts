/**
 * The chains USDC may arrive from or leave to, testnet only. Addresses from Circle's contract address pages, checked
 * against each chain through two independent public RPCs on 2026-12-30 (evidence/other-chains). Code hashes are
 * keccak256 of runtime code. A proxy does not change when it is upgraded, so the implementation is pinned too.
 * A difference closes that chain's route only.
 */
import { Refusal } from "@sync-stellar/domain";
import type { Hex } from "./hook.ts";

/** Where a proxy keeps its implementation: EIP-1967, and the older slot Circle's USDC proxy uses. */
export const EIP1967_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
export const ZOS_SLOT = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";

export interface EvmPin {
  readonly name: "usdc" | "tokenMessenger" | "messageTransmitter";
  readonly address: Hex;
  readonly codeHash: string;
  readonly slot: Hex;
  readonly implementation: Hex;
  readonly implementationCodeHash: string;
}

export interface EvmChain {
  readonly slug: "arc-testnet" | "base-sepolia" | "ethereum-sepolia" | "arbitrum-sepolia" | "op-sepolia";
  readonly name: string;
  readonly chainId: number;
  /** Circle's domain number. */
  readonly domain: number;
  /** The first is used; the second is what it is compared with. */
  readonly rpcUrls: readonly [string, string];
  readonly usdc: Hex;
  readonly tokenMessenger: Hex;
  readonly messageTransmitter: Hex;
  readonly explorer: string;
  /** The coin a wallet pays gas in there. */
  readonly gas: { readonly name: string; readonly symbol: string; readonly decimals: 18 };
  /** Circle's standard transfer from this chain: the longest it is expected to take. */
  readonly standardSeconds: number;
  /** What a screen says it usually takes into Stellar: one testnet transfer from each on 2026-12-30 (evidence/other-chains/live-in.jsonl). */
  readonly usualSeconds: number;
  /** Circle's fast transfer from this chain: not used by the app. Fee in basis points as Iris quoted it. */
  readonly fast: { readonly seconds: number; readonly feeBps: number } | null;
  /** Blocks on top of a mint before it is reported as done. */
  readonly confirmations: number;
  readonly pins: readonly EvmPin[];
}

const TOKEN_MESSENGER = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA";
const MESSAGE_TRANSMITTER = "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275";
const PROXY = "0xd2c8d48075d832fb7d07f6db5545a1bee37fdf886325c441a8dd1cef4c9dae99";
/** The TokenMessengerV2 implementation the four Ethereum-family testnets share. */
const L_TM: readonly [Hex, string] = ["0xf80e9e448f9d8cbfc42703419d78fe36fc350b76", "0x8436939c0b47276d23461f67f34b90dde93a926f6dccd127c32316fe4893c131"];

function pins(usdc: Hex, usdcCode: string, usdcImpl: readonly [Hex, string], tm: readonly [Hex, string], mt: readonly [Hex, string]): readonly EvmPin[] {
  const pin = (name: EvmPin["name"], address: Hex, codeHash: string, slot: Hex, impl: readonly [Hex, string]): EvmPin =>
    ({ name, address, codeHash, slot, implementation: impl[0], implementationCodeHash: impl[1] });
  return [
    pin("usdc", usdc, usdcCode, ZOS_SLOT, usdcImpl),
    pin("tokenMessenger", TOKEN_MESSENGER, PROXY, EIP1967_SLOT, tm),
    pin("messageTransmitter", MESSAGE_TRANSMITTER, PROXY, EIP1967_SLOT, mt),
  ];
}

const ETHER = { name: "Sepolia Ether", symbol: "ETH", decimals: 18 } as const;

function chain(c: Omit<EvmChain, "tokenMessenger" | "messageTransmitter">): EvmChain {
  return Object.freeze({ ...c, tokenMessenger: TOKEN_MESSENGER as Hex, messageTransmitter: MESSAGE_TRANSMITTER as Hex });
}

export const EVM_CHAINS: readonly EvmChain[] = Object.freeze([
  chain({
    slug: "arc-testnet", name: "Arc testnet", chainId: 5042002, domain: 26,
    rpcUrls: ["https://rpc.testnet.arc.io", "https://rpc.drpc.testnet.arc.io"], usdc: "0x3600000000000000000000000000000000000000",
    explorer: "https://testnet.arcscan.app", gas: { name: "USDC", symbol: "USDC", decimals: 18 },
    standardSeconds: 8, usualSeconds: 24, fast: null, confirmations: 1,
    pins: pins("0x3600000000000000000000000000000000000000", "0xc9987bd3af6b26a030951faa7eacc017b68343aeedf3ce5fe68f821c4b93939d",
      ["0xc6ad664ac6679f4ce74e10e91449c93ec1ae3ca6", "0x237a5899a4c4e1c8b60fe7626371778ce8ef0a554350cd92cdf8ae393f59966f"],
      ["0xf07c0ad13178a9ef5c3ffa0be69e0becd452bf6d", "0xcc9566f7c5416ae59643261497ede6f4f8b0bc7589f25659add9a52a90bb16b9"],
      ["0xa849059bc1f6fff867ef77bed6fa874f77a62466", "0x3b5d3d6b6036d5b0c88d727440fa7391d5ab0fb2c32ae68bea880589c5dbf578"]),
  }),
  chain({
    slug: "base-sepolia", name: "Base Sepolia", chainId: 84532, domain: 6,
    rpcUrls: ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"], usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    explorer: "https://sepolia.basescan.org", gas: ETHER, standardSeconds: 1140, usualSeconds: 925, fast: { seconds: 8, feeBps: 1.3 }, confirmations: 5,
    pins: pins("0x036CbD53842c5426634e7929541eC2318f3dCF7e", "0xedc5281a85c0efecd49999a1ef668390c59b88702f2d4a07029d7f5d63059d6c",
      ["0xd74cc5d436923b8ba2c179b4bca2841d8a52c5b5", "0x1254951e5483b882fd5def9452f58fe786eb3380c0bf9bb2744fa21a0a97a16c"], L_TM,
      ["0xb1ab861ea37bc0eabe3ee993731cd8e4ef7bdf5f", "0x1c103738027742a17d3758356fc53deff294f9ac593189e104542e781c6f04a5"]),
  }),
  chain({
    slug: "ethereum-sepolia", name: "Ethereum Sepolia", chainId: 11155111, domain: 0,
    rpcUrls: ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.drpc.org"], usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    explorer: "https://sepolia.etherscan.io", gas: ETHER, standardSeconds: 1140, usualSeconds: 947, fast: { seconds: 20, feeBps: 1 }, confirmations: 3,
    pins: pins("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", "0xcd3f29e2ea9c61dadd48bfeaf8b2884b6de9dfee7bf45329452c4c33d0868ceb",
      ["0xda317c1d3e835dd5f1be459006471acaa1289068", "0xf4898b096a273d86cda13cce6503404da4005565fae6026a94919b231229d85b"], L_TM,
      ["0x0bf2a7bc86e37684d45281e6a101dd639e918223", "0x297080a27a2eac52d1be79af05bfa640a70b9dbc80f68fbb9e8db530e44924fd"]),
  }),
  chain({
    slug: "arbitrum-sepolia", name: "Arbitrum Sepolia", chainId: 421614, domain: 3,
    rpcUrls: ["https://sepolia-rollup.arbitrum.io/rpc", "https://arbitrum-sepolia-rpc.publicnode.com"], usdc: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
    explorer: "https://sepolia.arbiscan.io", gas: ETHER, standardSeconds: 1140, usualSeconds: 1249, fast: { seconds: 8, feeBps: 1.3 }, confirmations: 20,
    pins: pins("0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", "0x9a736af6aac290d9196883e8686fc1d127ff657ca534fe4b88d6d40dc0bc6750",
      ["0xfbb8ee011af0f15ee171e79c0688d05a58f7f566", "0x0e90de50f17240a727ae2996a1f5f77d29b8945e26a83b0d9f175f2d4ca3082e"], L_TM,
      ["0x81066282d4ebf50142af2491daedb8376dcf420c", "0xc627ecd30515b8b6ab2b4ee9bffb4a84277f836fa599a556a1f507dc05eea476"]),
  }),
  chain({
    slug: "op-sepolia", name: "OP Sepolia", chainId: 11155420, domain: 2,
    rpcUrls: ["https://sepolia.optimism.io", "https://optimism-sepolia-rpc.publicnode.com"], usdc: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7",
    explorer: "https://sepolia-optimism.etherscan.io", gas: ETHER, standardSeconds: 1140, usualSeconds: 1528, fast: { seconds: 8, feeBps: 1.3 }, confirmations: 5,
    pins: pins("0x5fd84259d66Cd46123540766Be93DFE6D43130D7", "0x4fcc070c04b626ec98d9bf8a6d8b04ed093419a9d7e5336e1706c6651a3e4106",
      ["0x101e1c9757c99867a39ceb41117b44f2292cb253", "0x0f1d1d330ed412e2280e12a39e138522cfbdd2534b2fe9bbd49c5b3f9e60f0e1"], L_TM,
      ["0x31f70ece90f730e99e96993520ec7c65ab7a9da9", "0xbd2a229cd2e5aa72e1b1232795d20f3e217c7b8f4728eefbe86f457654b715a7"]),
  }),
]);

export const findChain = (domain: number): EvmChain | null => EVM_CHAINS.find((c) => c.domain === domain) ?? null;

export function chainOf(domain: number): EvmChain {
  const found = findChain(domain);
  if (!found) throw new Refusal("CCTP_UNSUPPORTED_CHAIN", { sourceDomain: String(domain) });
  return found;
}
