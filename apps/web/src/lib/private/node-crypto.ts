/** `node:crypto` for the shared packages when they run in the browser: sha256 only, which is all they ask of it. */
import { sha256 } from "@noble/hashes/sha2";

export function createHash(name: string) {
  if (name !== "sha256") throw new Error("unsupported hash");
  const hash = sha256.create();
  const self = {
    update(data: string | Uint8Array) {
      hash.update(typeof data === "string" ? new TextEncoder().encode(data) : data);
      return self;
    },
    digest(encoding?: "hex") {
      const bytes = hash.digest();
      return encoding === "hex" ? Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("") : bytes;
    },
  };
  return self;
}
