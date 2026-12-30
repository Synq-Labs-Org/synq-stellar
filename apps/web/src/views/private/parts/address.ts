/**
 * An address as it is typed. Its own checksum says whether it is mistyped, so that is said before anything is pressed:
 * once it is as long as an address, or once the field is left, and never while it is still being written.
 */
import { StrKey } from "@stellar/stellar-sdk";
import { useState } from "react";

const LENGTH = 56;
export const isAddress = (text: string): boolean => StrKey.isValidEd25519PublicKey(text) || StrKey.isValidContract(text);

export function useAddressCheck(text: string | null) {
  const [left, setLeft] = useState<string | null>(null);
  const good = text !== null && isAddress(text);
  const said = !text || good || (text.length < LENGTH && left !== text) ? null
    : text.length < LENGTH ? "That address isn't complete." : "That address has a mistake in it.";
  return { good, said, onBlur: () => setLeft(text) };
}
