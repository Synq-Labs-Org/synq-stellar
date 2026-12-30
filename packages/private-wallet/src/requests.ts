/**
 * A private request: what is asked for, sealed between the one asking and the one asked, using their receiving view
 * keys (X25519, both static). The server carries it and cannot read it; it cannot make one either, since only the two
 * hold the shared key. It is bound to this part, to who asks and whom, and to the network, so it cannot be moved.
 */
import { gcm } from "@noble/ciphers/aes";
import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { base64urlnopad } from "@scure/base";
import { Refusal } from "@sync-stellar/domain";
import { concat, randomBytes, U64_MAX } from "./bytes.ts";

export interface SealedAsk { asset: number; amount: bigint; title: string }
/** Where the sealed words belong. `passphrase` is the network's. */
export interface AskPlace { passphrase: string; partId: string; requesterId: string; payerId: string }

const text = new TextEncoder();
const PLAIN_LENGTH = 700;
const context = (place: AskPlace): Uint8Array =>
  text.encode(JSON.stringify(["sync-private-request/1", place.passphrase, place.partId, place.requesterId, place.payerId]));

function key(mySecret: Uint8Array, theirPublic: Uint8Array, place: AskPlace): Uint8Array {
  const shared = x25519.getSharedSecret(mySecret, theirPublic);
  if (shared.every((b) => b === 0)) throw new Error("low order");
  return hkdf(sha256, shared, sha256(context(place)), "Sync private request", 32);
}

/** `mySecret` is the asker's view secret and `theirPublic` the asked one's verified view key. */
export function sealAsk(ask: SealedAsk, place: AskPlace, mySecret: Uint8Array, theirPublic: Uint8Array): string {
  if (!Number.isInteger(ask.asset) || ask.asset <= 0 || ask.amount <= 0n || ask.amount > U64_MAX || [...ask.title].length > 140) {
    throw new Refusal("NOTE_BAD");
  }
  const nonce = randomBytes(12);
  // Padded to one length, so that the size says nothing of the words or the amount.
  const words = text.encode(JSON.stringify([ask.asset, ask.amount.toString(), ask.title]));
  if (words.length > PLAIN_LENGTH) throw new Refusal("NOTE_BAD");
  const plain = new Uint8Array(PLAIN_LENGTH).fill(0x20);
  plain.set(words);
  let k: Uint8Array;
  try {
    k = key(mySecret, theirPublic, place);
  } catch {
    throw new Refusal("VIEW_KEY_REFUSED");
  }
  return base64urlnopad.encode(concat(nonce, gcm(k, nonce, context(place)).encrypt(plain)));
}

/** Null when it was not sealed for this pair and this place, or was changed. Either of the two can open it. */
export function openAsk(sealed: string, place: AskPlace, mySecret: Uint8Array, theirPublic: Uint8Array): SealedAsk | null {
  try {
    const bytes = base64urlnopad.decode(sealed);
    const plain = gcm(key(mySecret, theirPublic, place), bytes.subarray(0, 12), context(place)).decrypt(bytes.subarray(12));
    const [asset, amount, title] = JSON.parse(new TextDecoder().decode(plain)) as [unknown, unknown, unknown];
    if (!Number.isInteger(asset) || typeof amount !== "string" || !/^[1-9][0-9]{0,19}$/.test(amount) || typeof title !== "string") return null;
    if (BigInt(amount) > U64_MAX) return null;
    return { asset: asset as number, amount: BigInt(amount), title };
  } catch {
    return null;
  }
}

/**
 * The payment ID a request is paid with, the same on every device of the payer. The note made with it is then the same
 * leaf, so the ledger itself shows whether this request was already paid.
 */
export const askPaymentId = (partId: string): Uint8Array => sha256(text.encode(`sync private request\n${partId}`)).subarray(0, 16);
