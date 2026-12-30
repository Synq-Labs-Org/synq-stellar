/** A one-time address is an ordinary Stellar key made from a 32-byte seed. Nothing here derives seeds or keeps them. */
import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { refuse } from "./refuse.ts";

export function oneTimeKey(seed: Uint8Array): Keypair {
  if (seed.length !== 32) refuse("seed");
  return Keypair.fromRawEd25519Seed(Buffer.from(seed));
}

/**
 * The id of the nth queued withdrawal from this address. It comes from the seed, so a request can be found on the
 * vault and cancelled with nothing but the recovery code.
 */
export function requestId(seed: Uint8Array, n: number): string {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(n);
  return createHash("sha256").update("Sync private request").update(seed).update(count).digest("hex");
}
