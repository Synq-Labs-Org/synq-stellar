import { nativeToScVal, type xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { STELLAR } from "./config.ts";

export interface StellarCall { readonly contract: string; readonly fn: string; readonly args: xdr.ScVal[] }

function bytes(hex: string): xdr.ScVal {
  if (!/^(0x)?([0-9a-fA-F]{2})+$/.test(hex)) throw new Refusal("CCTP_BAD_HEX");
  return nativeToScVal(Buffer.from(hex.replace(/^0x/, ""), "hex"), { type: "bytes" });
}

/** Permissionless: preflight showed an empty authorization list, so only the transaction source signs and pays. */
export function mintAndForwardCall(message: string, attestation: string): StellarCall {
  return { contract: STELLAR.forwarder, fn: "mint_and_forward", args: [bytes(message), bytes(attestation)] };
}

export function isNonceUsedCall(nonce: string): StellarCall {
  return { contract: STELLAR.messageTransmitter, fn: "is_nonce_used", args: [bytes(nonce)] };
}
