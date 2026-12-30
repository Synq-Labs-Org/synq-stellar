/**
 * The Varial browser extension (Freighter's new name) as a {@link WalletAdapter}. Imported only by walletAdapter.ts,
 * dynamically, so its code is fetched only when a member picks the wallet.
 */
import { getAddress, getNetwork, isConnected, requestAccess, signAuthEntry, signMessage, signTransaction } from "@stellar/varial-sdk";
import { toBase64Url } from "./signing.ts";
import { TESTNET_PASSPHRASE } from "./network.ts";
import { WalletError, type WalletAdapter } from "./walletAdapter.ts";

/** The member may switch account or network in the extension at any time, so both are read again before signing. */
async function stillOn(address: string): Promise<void> {
  const [account, network] = [await getAddress(), await getNetwork()];
  if (account.error || network.error) throw new WalletError("REFUSED");
  if (account.address !== address) throw new WalletError("ACCOUNT");
  if (network.networkPassphrase !== TESTNET_PASSPHRASE) throw new WalletError("NETWORK");
}

function signed<T>(value: T | null | "", error: unknown, signer: string, address: string): T {
  if (error || !value) throw new WalletError("REFUSED");
  if (signer && signer !== address) throw new WalletError("ACCOUNT");
  return value;
}

export const varial: WalletAdapter = {
  name: "Varial (formerly Freighter)",
  async connect() {
    const here = await isConnected();
    if (here.error || !here.isConnected) throw new WalletError("UNAVAILABLE");
    const access = await requestAccess();
    if (access.error || !access.address) throw new WalletError("REFUSED");
    const network = await getNetwork();
    if (network.error) throw new WalletError("REFUSED");
    return { address: access.address, networkPassphrase: network.networkPassphrase };
  },
  async signMessage(message, address) {
    await stillOn(address);
    const result = await signMessage(message, { networkPassphrase: TESTNET_PASSPHRASE, address });
    const value = signed<string | Uint8Array>(result.signedMessage, result.error, result.signerAddress, address);
    // Older extensions answer with bytes. The server takes base64.
    return typeof value === "string" ? value : toBase64Url(value).replace(/-/g, "+").replace(/_/g, "/");
  },
  async signTransaction(xdr, address) {
    await stillOn(address);
    const result = await signTransaction(xdr, { networkPassphrase: TESTNET_PASSPHRASE, address });
    return signed<string>(result.signedTxXdr, result.error, result.signerAddress, address);
  },
  async signAuthEntry(entry, address) {
    await stillOn(address);
    const result = await signAuthEntry(entry, { networkPassphrase: TESTNET_PASSPHRASE, address });
    return signed<string>(result.signedAuthEntry, result.error, result.signerAddress, address);
  },
};
