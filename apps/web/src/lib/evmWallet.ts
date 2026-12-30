/**
 * A wallet in the browser, spoken to by the browser's own standards: found by EIP-6963, asked by EIP-1193. No package.
 * The chain it is switched to or given is the one pinned here and nothing a server says.
 *
 * On Arc the gas coin is USDC itself: the native balance (18 decimals) and the token (6 decimals) are one balance, so
 * the fee has to be left over beside the amount. Elsewhere gas is paid in the chain's own coin.
 */
import { ARC_CHAIN, type SourceChain } from "./chains.ts";

export interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, listener: (value: unknown) => void): void;
  removeListener?(event: string, listener: (value: unknown) => void): void;
}
export interface FoundWallet {
  uuid: string;
  name: string;
  provider: Eip1193;
}

/** What a wallet is given when it does not know the chain. */
export const chainParams = (chain: SourceChain) => ({
  chainId: `0x${chain.chainId.toString(16)}`, chainName: chain.name, nativeCurrency: chain.gas, rpcUrls: [chain.rpcUrl], blockExplorerUrls: [chain.explorer],
});
export const ARC_PARAMS = chainParams(ARC_CHAIN);

/** More than an approval and a burn take together. */
const GAS_UNITS = 400_000n;

/** Calls `onFound` for every wallet that announces itself, now or later. Returns what stops listening. */
export function discoverWallets(onFound: (wallets: FoundWallet[]) => void): () => void {
  const found = new Map<string, FoundWallet>();
  const announced = (event: Event) => {
    const detail = (event as CustomEvent<{ info?: { uuid?: unknown; name?: unknown }; provider?: Eip1193 }>).detail;
    const { uuid, name } = detail?.info ?? {};
    if (typeof uuid !== "string" || typeof name !== "string" || typeof detail?.provider?.request !== "function" || found.has(uuid)) return;
    found.set(uuid, { uuid, name: name.slice(0, 40), provider: detail.provider });
    onFound([...found.values()]);
  };
  window.addEventListener("eip6963:announceProvider", announced);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  return () => window.removeEventListener("eip6963:announceProvider", announced);
}

/** The wallet said no: nothing was signed or sent. Anything else that goes wrong says nothing about that. */
export const walletRefused = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 4001 || code === 4100;
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const quantity = (value: unknown): bigint => {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) throw new Error("WALLET_UNREADABLE");
  return BigInt(value);
};
const word = (address: string): string => address.slice(2).toLowerCase().padStart(64, "0");
const first = (accounts: unknown): string | null => {
  const found = Array.isArray(accounts) ? (accounts[0] as unknown) : null;
  return typeof found === "string" && ADDRESS.test(found) ? found.toLowerCase() : null;
};

/** Asks the person to share an account. */
export const connectAccount = async (wallet: Eip1193): Promise<string | null> => first(await wallet.request({ method: "eth_requestAccounts" }));
/** The account shared now, without asking. */
export const currentAccount = async (wallet: Eip1193): Promise<string | null> => first(await wallet.request({ method: "eth_accounts" }));
export const onChain = async (wallet: Eip1193, chain: SourceChain): Promise<boolean> =>
  quantity(await wallet.request({ method: "eth_chainId" })) === BigInt(chain.chainId);
export const onArc = (wallet: Eip1193): Promise<boolean> => onChain(wallet, ARC_CHAIN);

/** Switches the wallet to a pinned chain, adding it first where the wallet does not know it. */
export async function switchTo(wallet: Eip1193, chain: SourceChain): Promise<void> {
  const params = chainParams(chain);
  try {
    await wallet.request({ method: "wallet_switchEthereumChain", params: [{ chainId: params.chainId }] });
  } catch (error) {
    if (walletRefused(error)) throw error;
    await wallet.request({ method: "wallet_addEthereumChain", params: [params] });
  }
}
export const switchToArc = (wallet: Eip1193): Promise<void> => switchTo(wallet, ARC_CHAIN);

export interface Funds {
  /** USDC held, in six decimals. */
  units: bigint;
  /** The gas coin held, in eighteen. On Arc it is the same money as `units`. */
  native: bigint;
  /** What the two transactions could cost, in eighteen. */
  fee: bigint;
  /** What Circle's token messenger may take now, in six decimals. */
  allowance: bigint;
}

/** Throws when anything cannot be read: an unread balance is never nothing. */
export async function readFunds(wallet: Eip1193, owner: string, chain: SourceChain = ARC_CHAIN): Promise<Funds> {
  const call = (data: string) => wallet.request({ method: "eth_call", params: [{ to: chain.usdc, data }, "latest"] });
  const [units, native, price, allowance] = await Promise.all([
    call(`0x70a08231${word(owner)}`),
    wallet.request({ method: "eth_getBalance", params: [owner, "latest"] }),
    wallet.request({ method: "eth_gasPrice" }),
    call(`0xdd62ed3e${word(owner)}${word(chain.tokenMessenger)}`),
  ]);
  return { units: quantity(units), native: quantity(native), fee: quantity(price) * GAS_UNITS, allowance: quantity(allowance) };
}

export type Short = "usdc" | "gas" | null;
/** What is missing to send `units`. Where the gas coin is the USDC itself, the fee must be left over beside it. */
export const shortOf = (funds: Funds, units: bigint, chain: SourceChain = ARC_CHAIN): Short =>
  funds.units < units ? "usdc" : funds.native < (chain.gas.symbol === "USDC" ? units * 10n ** 12n : 0n) + funds.fee ? "gas" : null;

/** Asks the wallet to sign and send one call with no coin attached. */
export async function sendCall(wallet: Eip1193, from: string, call: { to: string; data: string }): Promise<string> {
  const hash = await wallet.request({ method: "eth_sendTransaction", params: [{ from, to: call.to, data: call.data, value: "0x0" }] });
  if (typeof hash !== "string" || !HASH.test(hash)) throw new Error("WALLET_NO_HASH");
  return hash.toLowerCase();
}

export type Mined = "success" | "reverted" | null;
export async function receiptOf(wallet: Eip1193, hash: string): Promise<Mined> {
  const receipt = (await wallet.request({ method: "eth_getTransactionReceipt", params: [hash] })) as { status?: unknown } | null;
  return receipt?.status === "0x1" ? "success" : receipt?.status === "0x0" ? "reverted" : null;
}

/** Whether a hash is this very call, another one, or one the wallet does not know. */
export async function isCall(wallet: Eip1193, hash: string, call: { to: string; data: string }): Promise<"yes" | "no" | "unknown"> {
  const sent = (await wallet.request({ method: "eth_getTransactionByHash", params: [hash] })) as { to?: unknown; input?: unknown } | null;
  if (!sent || typeof sent.to !== "string" || typeof sent.input !== "string") return "unknown";
  return sent.to.toLowerCase() === call.to.toLowerCase() && sent.input.toLowerCase() === call.data.toLowerCase() ? "yes" : "no";
}
