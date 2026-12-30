/**
 * The chains this app knows, testnet only, as the browser pins them. The server's table is in plugins/cctp/src/chains.ts
 * and a test holds the two equal. Nothing a server says can change an address here.
 */
export interface SourceChain {
  readonly chainId: number;
  /** Circle's domain number. */
  readonly domain: number;
  readonly name: string;
  /** The server's name for the pair with Stellar testnet. */
  readonly pair: string;
  readonly usdc: string;
  readonly tokenMessenger: string;
  readonly messageTransmitter: string;
  /** What a wallet is given when it does not know the chain. */
  readonly rpcUrl: string;
  readonly explorer: string;
  readonly gas: { readonly name: string; readonly symbol: string; readonly decimals: 18 };
}

const TOKEN_MESSENGER = "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa";
const MESSAGE_TRANSMITTER = "0xe737e5cebeeba77efe34d4aa090756590b1ce275";
const ETH = { name: "Sepolia Ether", symbol: "ETH", decimals: 18 } as const;

const chain = (
  slug: string, name: string, chainId: number, domain: number, usdc: string, rpcUrl: string, explorer: string, gas: SourceChain["gas"] = ETH,
): SourceChain => ({
  chainId, domain, name, pair: `${slug}:stellar-testnet`, usdc, tokenMessenger: TOKEN_MESSENGER, messageTransmitter: MESSAGE_TRANSMITTER,
  rpcUrl, explorer, gas,
});

/** Arc first: it is what a screen offers where no other chain was picked. */
export const ARC_CHAIN = chain("arc-testnet", "Arc Testnet", 5042002, 26, "0x3600000000000000000000000000000000000000",
  "https://rpc.testnet.arc.io", "https://testnet.arcscan.app", { name: "USDC", symbol: "USDC", decimals: 18 });
export const CHAINS: readonly SourceChain[] = [
  ARC_CHAIN,
  chain("base-sepolia", "Base Sepolia", 84532, 6, "0x036cbd53842c5426634e7929541ec2318f3dcf7e", "https://sepolia.base.org", "https://sepolia.basescan.org"),
  chain("ethereum-sepolia", "Ethereum Sepolia", 11155111, 0, "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",
    "https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.etherscan.io"),
  chain("arbitrum-sepolia", "Arbitrum Sepolia", 421614, 3, "0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d",
    "https://sepolia-rollup.arbitrum.io/rpc", "https://sepolia.arbiscan.io"),
  chain("op-sepolia", "OP Sepolia", 11155420, 2, "0x5fd84259d66cd46123540766be93dfe6d43130d7", "https://sepolia.optimism.io", "https://sepolia-optimism.etherscan.io"),
];

export const chainByDomain = (domain: number): SourceChain | null => CHAINS.find((c) => c.domain === domain) ?? null;
export const chainById = (chainId: number): SourceChain | null => CHAINS.find((c) => c.chainId === chainId) ?? null;
