import { authorizeEntry, Keypair, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

/** Signs authorization entries for one address. Implementations own the key; this package never does. */
export interface AuthSigner {
  readonly address: string;
  signAuthEntry(entryXdr: string, validUntilLedger: number, networkPassphrase: string): Promise<string>;
}

/** Signs a transaction envelope. It returns only a signature, so it cannot change what gets submitted. */
export interface EnvelopeSigner {
  readonly publicKey: string;
  signEnvelope(txXdr: string, networkPassphrase: string): Promise<Uint8Array>;
}

/** Adapters over a caller-held ed25519 keypair (disposable testnet keys). */
export function keypairAuthSigner(keypair: Keypair): AuthSigner {
  return {
    address: keypair.publicKey(),
    async signAuthEntry(entryXdr, validUntilLedger, passphrase) {
      const entry = xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64");
      return (await authorizeEntry(entry, keypair, validUntilLedger, passphrase)).toXdr("base64");
    },
  };
}

export function keypairEnvelopeSigner(keypair: Keypair): EnvelopeSigner {
  return {
    publicKey: keypair.publicKey(),
    async signEnvelope(txXdr, passphrase) {
      return keypair.sign(TransactionBuilder.fromXdr(txXdr, passphrase).hash());
    },
  };
}
