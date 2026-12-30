/** The 176-byte sealed message of spec section 6. */
import { gcm } from "@noble/ciphers/aes";
import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { Refusal } from "@sync-stellar/domain";
import { concat, fromHex, isField, randomBytes, toHex, U64_MAX, type Hex32 } from "./bytes.ts";

export const SEALED_LENGTH = 176;
export const PLAIN_LENGTH = 128;
const FORMAT = 1;

export const KIND = { payIn: 1, payment: 2, change: 3, swap: 4, merge: 5 } as const;
export type Kind = (typeof KIND)[keyof typeof KIND];

export interface NoteMessage {
  kind: Kind;
  asset: number;
  amount: bigint;
  rho: Hex32;
  /** Who says they sent it. Nothing proves this. */
  sender: Hex32;
  /** 16 bytes. */
  paymentId: Uint8Array;
  /** Up to 32 bytes. */
  memo: Uint8Array;
}

export function encodeNote(note: NoteMessage): Uint8Array {
  if (!isField(note.rho) || !isField(note.sender) || note.paymentId.length !== 16 || note.memo.length > 32
    || note.amount < 0n || note.amount > U64_MAX || !Number.isInteger(note.asset) || note.asset < 0 || note.asset > 0xffff_ffff) {
    throw new Refusal("NOTE_BAD");
  }
  const out = new Uint8Array(PLAIN_LENGTH);
  const view = new DataView(out.buffer);
  out[0] = FORMAT;
  out[1] = note.kind;
  view.setUint32(4, note.asset, true);
  view.setBigUint64(8, note.amount, true);
  out.set(fromHex(note.rho, 32), 16);
  out.set(fromHex(note.sender, 32), 48);
  out.set(note.paymentId, 80);
  out.set(note.memo, 96);
  return out;
}

function decodeNote(plain: Uint8Array): NoteMessage | null {
  if (plain.length !== PLAIN_LENGTH || plain[0] !== FORMAT || plain[2] !== 0 || plain[3] !== 0) return null;
  const kind = plain[1]!;
  if (!(Object.values(KIND) as number[]).includes(kind)) return null;
  const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  const rho = toHex(plain.subarray(16, 48));
  const sender = toHex(plain.subarray(48, 80));
  if (!isField(rho) || !isField(sender)) return null;
  // Trailing zeros of the memo are padding.
  let end = 128;
  while (end > 96 && plain[end - 1] === 0) end--;
  return {
    kind: kind as Kind, asset: view.getUint32(4, true), amount: view.getBigUint64(8, true), rho, sender,
    paymentId: plain.slice(80, 96), memo: plain.slice(96, end),
  };
}

function keys(secret: Uint8Array, other: Uint8Array, ephemeral: Uint8Array, viewPublic: Uint8Array) {
  const shared = x25519.getSharedSecret(secret, other);
  // A low-order public key gives a shared secret anybody can compute.
  if (shared.every((b) => b === 0)) throw new Error("low order");
  const okm = hkdf(sha256, shared, concat(ephemeral, viewPublic), "Sync sealed note", 44);
  return { key: okm.subarray(0, 32), nonce: okm.subarray(32) };
}

/** `ephemeralSecret` is for tests only: it must be fresh and random for every message. */
export function sealNote(note: NoteMessage, viewPublic: Uint8Array, ephemeralSecret: Uint8Array = randomBytes(32)): Uint8Array {
  const plain = encodeNote(note);
  const ephemeral = x25519.getPublicKey(ephemeralSecret);
  let k: ReturnType<typeof keys>;
  try {
    k = keys(ephemeralSecret, viewPublic, ephemeral, viewPublic);
  } catch {
    throw new Refusal("VIEW_KEY_REFUSED");
  }
  return concat(ephemeral, gcm(k.key, k.nonce).encrypt(plain));
}

/** Null when the message is not for this key or has been changed. */
export function openNote(sealed: Uint8Array, viewSecret: Uint8Array, viewPublic: Uint8Array): NoteMessage | null {
  if (sealed.length !== SEALED_LENGTH) return null;
  try {
    const ephemeral = sealed.subarray(0, 32);
    const k = keys(viewSecret, ephemeral, ephemeral, viewPublic);
    return decodeNote(gcm(k.key, k.nonce).decrypt(sealed.subarray(32)));
  } catch {
    return null;
  }
}
