/**
 * Makes the local key that encrypts signed transaction bytes, once, in the gitignored .secrets (mode 600).
 * Nothing prints it. Export it for a process with:  set -a; . .secrets/signed-bytes.env; set +a
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("../../.secrets/", import.meta.url));
export const keyFile = `${directory}signed-bytes.env`;

/** The value of SIGNED_BYTES_KEYS, created on first use. An existing file is never overwritten. */
export function localSignedBytesKeys() {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(keyFile, `SIGNED_BYTES_KEYS=local1:${randomBytes(32).toString("base64")}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  chmodSync(keyFile, 0o600);
  const found = /^SIGNED_BYTES_KEYS=(\S+)$/m.exec(readFileSync(keyFile, "utf8"));
  if (!found) throw new Error(`${keyFile} holds no SIGNED_BYTES_KEYS line`);
  return found[1];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  localSignedBytesKeys();
  console.log(`signed-bytes key is in ${keyFile}`);
}
