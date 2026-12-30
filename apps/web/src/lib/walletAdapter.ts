/**
 * An outside Stellar wallet in this browser, behind one interface so that the screens and tests never touch a wallet
 * SDK. The wallet's code is loaded only when the member picks it. No key and no seed phrase ever reaches this page.
 */
import { TESTNET_PASSPHRASE } from "./network.ts";

export interface WalletAdapter {
  name: string;
  /** The account the member lets this page see, and the network the wallet is on. Asks them in the wallet. */
  connect(): Promise<{ address: string; networkPassphrase: string }>;
  /** SEP-53: proves the key and moves nothing. */
  signMessage(message: string, address: string): Promise<string>;
  /** A challenge transaction with sequence 0, which is never sent. */
  signTransaction(xdr: string, address: string): Promise<string>;
  /** The preimage of one Soroban authorization entry; answers the signature. This one does move money, once sent. */
  signAuthEntry(preimage: string, address: string): Promise<string>;
}

export class WalletError extends Error {
  readonly reason: "UNAVAILABLE" | "REFUSED" | "NETWORK" | "ACCOUNT";
  constructor(reason: WalletError["reason"]) {
    super(`WALLET_${reason}`);
    this.reason = reason;
  }
}

export const WALLET_PROBLEM: Record<WalletError["reason"], string> = {
  UNAVAILABLE: "No wallet could be reached in this browser. Browser wallets run on a desktop computer; phone wallets are not supported yet.",
  REFUSED: "The wallet did not sign. Nothing was sent.",
  NETWORK: "The wallet is on another network. Switch it to Testnet and try again. Nothing was signed.",
  ACCOUNT: "The wallet is on another account than the one chosen. Switch accounts in the wallet and try again.",
};

export async function connectTestnet(wallet: WalletAdapter): Promise<string> {
  const { address, networkPassphrase } = await wallet.connect();
  if (networkPassphrase !== TESTNET_PASSPHRASE) throw new WalletError("NETWORK");
  return address;
}

type Loader = () => Promise<WalletAdapter>;
let loader: Loader = async () => (await import("./varial.ts")).varial;
export const loadWallet = (): Promise<WalletAdapter> => loader();
export function setWalletLoader(next: Loader): void {
  loader = next;
}
