/** The receiving key given to contacts: owner id and view public key. It is never put on the ledger. */
import { sha256 } from "@noble/hashes/sha2";
import { bech32m } from "@scure/base";
import { Address, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { concat, fromHex, isField, toHex, type Hex32 } from "./bytes.ts";

const PREFIX = "syncpay";

export interface ReceivingKey { owner: Hex32; viewPublic: Uint8Array }

function check(key: ReceivingKey): ReceivingKey {
  if (!isField(key.owner) || key.viewPublic.length !== 32) throw new Refusal("RECEIVING_KEY_BAD");
  return key;
}

export function encodeReceivingKey(key: ReceivingKey): string {
  check(key);
  return bech32m.encode(PREFIX, bech32m.toWords(concat(fromHex(key.owner, 32), key.viewPublic)), false);
}

export function decodeReceivingKey(text: string): ReceivingKey {
  let bytes: Uint8Array;
  try {
    const decoded = bech32m.decode(text.trim() as `${string}1${string}`, false);
    if (decoded.prefix !== PREFIX) throw new Error("prefix");
    bytes = bech32m.fromWords(decoded.words);
  } catch {
    throw new Refusal("RECEIVING_KEY_BAD");
  }
  if (bytes.length !== 64) throw new Refusal("RECEIVING_KEY_BAD");
  return check({ owner: toHex(bytes.subarray(0, 32)), viewPublic: bytes.slice(32) });
}

export const networkId = (passphrase: string): Uint8Array => sha256(new TextEncoder().encode(passphrase));

/**
 * The exact bytes the owner's Stellar account signs so that a payer can tell the key is really theirs: the XDR of
 * ["Sync receiving key", network id, account, owner, view_pk]. A passkey signs their sha256 as its challenge.
 */
export function receivingKeyMessage(passphrase: string, account: string, key: ReceivingKey): Uint8Array {
  check(key);
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvString("Sync receiving key"),
    xdr.ScVal.scvBytes(networkId(passphrase)),
    Address.fromString(account).toScVal(),
    xdr.ScVal.scvBytes(fromHex(key.owner, 32)),
    xdr.ScVal.scvBytes(key.viewPublic),
  ]).toXdr();
}
