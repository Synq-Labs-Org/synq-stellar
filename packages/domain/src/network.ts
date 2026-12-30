import { createHash } from "node:crypto";
import { Refusal } from "./refusal.ts";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

/** Raised when testnet is reset: bindings and asset IDs from before a reset then stop matching. */
export const STELLAR_TESTNET_EPOCH = "1";

export interface NetworkDescriptor {
  readonly profile: "TESTNET";
  readonly passphrase: string;
  readonly networkId: string;
  readonly rpcUrl: string;
}

/** The only write-enabled profile. A different passphrase is refused before anything can be signed. */
export function testnetDescriptor(rpcUrl: string, passphrase: string = TESTNET_PASSPHRASE): NetworkDescriptor {
  if (passphrase !== TESTNET_PASSPHRASE) throw new Refusal("NETWORK_MISMATCH", { profile: "TESTNET" });
  if (new URL(rpcUrl).protocol !== "https:" && new URL(rpcUrl).hostname !== "localhost") throw new Refusal("RPC_NOT_HTTPS");
  return { profile: "TESTNET", passphrase, networkId: createHash("sha256").update(passphrase).digest("hex"), rpcUrl };
}

export function assertSameNetwork(network: NetworkDescriptor, observedPassphrase: string): void {
  if (network.passphrase !== observedPassphrase) throw new Refusal("NETWORK_MISMATCH", { profile: network.profile });
}
