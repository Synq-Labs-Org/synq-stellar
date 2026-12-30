import { readFileSync, statSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";

/** The purse key lives in its own file. Group, member, sponsor and recovery keys are never loaded here. */
export function loadPurseKeypair(path: string): Keypair {
  if ((statSync(path).mode & 0o077) !== 0) throw new Refusal("PURSE_KEY_PERMISSIONS");
  try {
    return Keypair.fromSecret(readFileSync(path, "utf8").trim());
  } catch {
    throw new Refusal("PURSE_KEY_INVALID");
  }
}
