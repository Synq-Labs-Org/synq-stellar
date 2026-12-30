/**
 * The app as built, for invoices.ts only, with a stand-in for a guest's browser wallet: it puts the transaction on the
 * page and waits for the script to sign it with a key of its own. Never part of the app build.
 */
import { setWalletLoader, type WalletAdapter } from "../../src/lib/walletAdapter.ts";
import { TESTNET_PASSPHRASE } from "../../src/lib/network.ts";
import "./main.tsx";

const page = window as unknown as { simulatedGuest?: string; toSign?: string | null; signed?: string | null };
const asked = async (): Promise<never> => { throw new Error("the simulated wallet signs transactions only"); };

setWalletLoader(async (): Promise<WalletAdapter> => ({
  name: "Simulated wallet",
  connect: async () => ({ address: page.simulatedGuest!, networkPassphrase: TESTNET_PASSPHRASE }),
  signMessage: asked,
  signAuthEntry: asked,
  signTransaction: async (xdr) => {
    page.signed = null;
    page.toSign = xdr;
    while (!page.signed) await new Promise((r) => setTimeout(r, 100));
    return page.signed;
  },
}));
