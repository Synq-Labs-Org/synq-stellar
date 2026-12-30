import { StrKey } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";

/** ScAddress orders accounts before contracts, then by the 32 raw bytes. This is not strkey string order. */
function sortKey(address: string): Buffer {
  if (StrKey.isValidEd25519PublicKey(address)) return Buffer.concat([Buffer.from([0]), StrKey.decodeEd25519PublicKey(address)]);
  if (StrKey.isValidContract(address)) return Buffer.concat([Buffer.from([1]), StrKey.decodeContract(address)]);
  throw new Refusal("ADDRESS_INVALID");
}

export function compareAddresses(a: string, b: string): number {
  return Buffer.compare(sortKey(a), sortKey(b));
}
