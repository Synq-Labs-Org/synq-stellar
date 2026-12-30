/**
 * Guards against signing keys entering the watcher process environment.
 * The watcher reads public ledger state and writes only market record tables.
 */

// Any secret this repo knows by name, not only signing keys: the collector needs none of them. A public key is no secret.
const FORBIDDEN_KEY_NAME =
  /SECRET|PRIVATE_KEY|SIGNING|SEED|MNEMONIC|RECOVERY|SIGNED_BYTES|KEY_(FILE|DIR|SOURCE)|(?<!PUBLIC)_KEYS?$|^KEYS?$/i;
const STELLAR_SECRET_VALUE = /\bS[A-Z2-7]{55}\b/;

export class SigningKeyRefusedError extends Error {
  readonly variable: string;
  constructor(variable: string) {
    super(`Watcher refused to start: signing key detected in environment variable ${variable}`);
    this.variable = variable;
  }
}

/** Throws if any environment variable name or value looks like a signing key. Never logs the value. */
export function assertNoSigningKeys(env: Readonly<Record<string, string | undefined>>): void {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue;
    if (FORBIDDEN_KEY_NAME.test(name)) {
      throw new SigningKeyRefusedError(name);
    }
    if (STELLAR_SECRET_VALUE.test(value)) {
      throw new SigningKeyRefusedError(name);
    }
  }
}
