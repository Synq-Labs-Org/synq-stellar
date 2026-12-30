/**
 * The recovery code (16 bytes) and what the wallet remembers, on this device. Both are encrypted with AES-GCM under a
 * key that WebCrypto will not hand out, kept in IndexedDB, and bound to the signed-in member, the network and the pool.
 *
 * What this does not protect against: a script running in this page can ask for the key to decrypt, as this code does;
 * and anybody using this unlocked device while signed in can use the wallet. It only keeps the code from being read out
 * of storage as it lies. Copying the browser's whole profile may copy the key with it.
 */
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { parseRecoveryCode } from "@sync-stellar/private-wallet/secrets";

export interface VaultScope { userId: string; network: string; pool: string }
interface Sealed { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }
import { VAULT_PREFIX, type Store } from "./store.ts";

export function openVault(store: Store, scope: VaultScope) {
  const id = `${VAULT_PREFIX}${scope.userId}|${scope.network}|${scope.pool}`;
  const bound = (what: string) => new TextEncoder().encode(`${id}|${what}`);

  async function key(): Promise<CryptoKey> {
    const found = await store.get(`${id}|key`) as CryptoKey | undefined;
    if (found) return found;
    const made = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await store.set(`${id}|key`, made);
    return made;
  }
  async function write(what: string, plain: Uint8Array<ArrayBuffer>): Promise<void> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bound(what) }, await key(), plain);
    await store.set(`${id}|${what}`, { iv, data } satisfies Sealed);
  }
  async function read(what: string): Promise<Uint8Array | null> {
    const found = await store.get(`${id}|${what}`) as Sealed | undefined;
    if (!found) return null;
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: found.iv, additionalData: bound(what) }, await key(), found.data));
  }

  return {
    async saveCode(code: string): Promise<void> {
      await write("code", new Uint8Array(parseRecoveryCode(code).entropy));
    },
    async code(): Promise<string | null> {
      const entropy = await read("code");
      return entropy ? entropyToMnemonic(entropy, wordlist) : null;
    },
    async saveState(text: string): Promise<void> {
      await write("state", new TextEncoder().encode(text));
    },
    async state(): Promise<string | null> {
      const bytes = await read("state");
      return bytes ? new TextDecoder().decode(bytes) : null;
    },
    async forget(): Promise<void> {
      for (const found of await store.keys()) if (found.startsWith(`${id}|`)) await store.delete(found);
    },
  };
}
export type Vault = ReturnType<typeof openVault>;

