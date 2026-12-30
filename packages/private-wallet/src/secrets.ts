/** The recovery code and everything derived from it (spec section 2). */
import { ed25519, x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { Refusal } from "@sync-stellar/domain";
import { hex32, randomBytes, reduce, toHex, type Hex32 } from "./bytes.ts";
import type { ProverSecrets } from "./prover.ts";

const SALT = "Sync private wallet";
const HIDDEN = "[private wallet secrets]";

/** A new 12-word code holding 128 random bits. */
export function newRecoveryCode(entropy: Uint8Array = randomBytes(16)): string {
  if (entropy.length !== 16) throw new Refusal("BAD_ENTROPY");
  return entropyToMnemonic(entropy, wordlist);
}

/** Capitals and extra white space are forgiven. A refusal names a word by its place, never by its text. */
export function parseRecoveryCode(text: string): { code: string; entropy: Uint8Array } {
  const words = text.normalize("NFKD").toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length !== 12) throw new Refusal("RECOVERY_WORD_COUNT", { count: String(words.length) });
  const unknown = words.findIndex((word) => !wordlist.includes(word));
  if (unknown >= 0) throw new Refusal("RECOVERY_UNKNOWN_WORD", { place: String(unknown + 1) });
  const code = words.join(" ");
  try {
    return { code, entropy: mnemonicToEntropy(code, wordlist) };
  } catch {
    throw new Refusal("RECOVERY_CHECKSUM");
  }
}

export class WalletSecrets {
  readonly #ikm: Uint8Array;

  private constructor(ikm: Uint8Array) { this.#ikm = ikm; }

  static fromCode(text: string): WalletSecrets { return new WalletSecrets(parseRecoveryCode(text).entropy); }

  #expand(label: string, length: number): Uint8Array { return hkdf(sha256, this.#ikm, SALT, label, length); }

  forProver(): ProverSecrets {
    return { nk64: toHex(this.#expand("nk", 64)), spend64: toHex(this.#expand("spend", 64)), exitPk: toHex(this.exitPublic()) };
  }

  exitPublic(): Uint8Array { return ed25519.getPublicKey(this.#expand("exit", 32)); }
  signExit(message: Uint8Array): Uint8Array { return ed25519.sign(message, this.#expand("exit", 32)); }

  viewSecret(): Uint8Array { return this.#expand("view", 32); }
  viewPublic(): Uint8Array { return x25519.getPublicKey(this.viewSecret()); }

  /** The random number of output `index` of a payment: the same every time, so a payment can be sealed again. */
  noteRandom(paymentId: Uint8Array, index: number): Hex32 {
    if (paymentId.length !== 16 || !Number.isInteger(index) || index < 0 || index > 255) throw new Refusal("BAD_PAYMENT_ID");
    const label = new Uint8Array([...new TextEncoder().encode("note"), ...paymentId, index]);
    return hex32(reduce(hkdf(sha256, this.#expand("rho", 32), SALT, label, 64)));
  }

  /** ed25519 seed of one-time address n. */
  oneTimeSeed(n: number): Uint8Array {
    if (!Number.isSafeInteger(n) || n < 0) throw new Refusal("BAD_ADDRESS_NUMBER");
    return this.#expand(`address/${n}`, 32);
  }

  toString(): string { return HIDDEN; }
  toJSON(): string { return HIDDEN; }
  [Symbol.for("nodejs.util.inspect.custom")](): string { return HIDDEN; }
}
