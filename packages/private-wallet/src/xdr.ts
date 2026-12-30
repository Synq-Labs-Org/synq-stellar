/** The values the pool contract reads, and the bytes it hashes (spec section 5). */
import { sha256 } from "@noble/hashes/sha2";
import { Address, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { fromHex, toHex, U64_MAX, type Hex32 } from "./bytes.ts";
import type { Proof } from "./prover.ts";
import { networkId } from "./receiving.ts";
import { SEALED_LENGTH } from "./sealed.ts";

export interface Side {
  recipient: string | null;
  relayer: string | null;
  fee: bigint;
  /** Unix seconds of ledger time. */
  deadline: number;
  sealed: [Uint8Array, Uint8Array];
  requireLeaf: Hex32 | null;
}
/** `inputs`: root, nf1, nf2, cm1, cm2, pub_out, pub_asset. */
export interface Spend { proof: Proof; inputs: Hex32[]; side: Side }

export function u32(value: number): xdr.ScVal {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) throw new Refusal("OUT_OF_RANGE");
  return xdr.ScVal.scvU32(value);
}
export function u64(value: bigint): xdr.ScVal {
  if (value < 0n || value > U64_MAX) throw new Refusal("OUT_OF_RANGE");
  return xdr.ScVal.scvU64(value);
}
export const bytes = (value: Uint8Array): xdr.ScVal => xdr.ScVal.scvBytes(value);
export const word = (value: Hex32): xdr.ScVal => bytes(fromHex(value, 32));
export const address = (value: string): xdr.ScVal => Address.fromString(value).toScVal();
const optional = <T>(value: T | null, encode: (v: T) => xdr.ScVal): xdr.ScVal => value === null ? xdr.ScVal.scvVoid() : encode(value);

/** A contract struct: a map with symbol keys, which must be in order. */
const struct = (fields: Record<string, xdr.ScVal>): xdr.ScVal => xdr.ScVal.scvMap(
  Object.keys(fields).sort().map((key) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key]! })));

export function sideToScVal(side: Side): xdr.ScVal {
  if (side.sealed.length !== 2 || side.sealed.some((s) => s.length !== SEALED_LENGTH)) throw new Refusal("SIDE_BAD");
  if (!Number.isSafeInteger(side.deadline)) throw new Refusal("SIDE_BAD");
  return struct({
    deadline: u64(BigInt(side.deadline)),
    fee: u64(side.fee),
    recipient: optional(side.recipient, address),
    relayer: optional(side.relayer, address),
    require_leaf: optional(side.requireLeaf, word),
    sealed: xdr.ScVal.scvVec(side.sealed.map(bytes)),
  });
}

export function spendToScVal(spend: Spend): xdr.ScVal {
  if (spend.inputs.length !== 7) throw new Refusal("SPEND_BAD");
  return struct({
    inputs: xdr.ScVal.scvVec(spend.inputs.map(word)),
    proof: struct({ a: bytes(fromHex(spend.proof.a, 96)), b: bytes(fromHex(spend.proof.b, 192)), c: bytes(fromHex(spend.proof.c, 96)) }),
    side: sideToScVal(spend.side),
  });
}

const digest = (value: xdr.ScVal): Uint8Array => sha256(value.toXdr());

/** The eighth public input: sha256 of (network id, pool, side) with the first byte cleared. */
export function extOf(passphrase: string, pool: string, side: Side): Hex32 {
  const hash = digest(xdr.ScVal.scvVec([bytes(networkId(passphrase)), address(pool), sideToScVal(side)]));
  hash[0] = 0;
  return toHex(hash);
}

export interface OpenExit { asset: number; amount: bigint; rho: Hex32; position: number; to: string }

/** The 32 bytes the open-exit key signs. */
export function openExitDigest(passphrase: string, pool: string, exit: OpenExit): Uint8Array {
  return digest(xdr.ScVal.scvVec([
    xdr.ScVal.scvString("Sync open exit"), bytes(networkId(passphrase)), address(pool),
    u32(exit.asset), u64(exit.amount), word(exit.rho), u32(exit.position), address(exit.to),
  ]));
}

// ---------------------------------------------------------------- the pool's arguments

export const payInArgs = (from: string, payIn: { asset: number; amount: bigint; oc: Hex32; sealed: Uint8Array }): xdr.ScVal[] => {
  if (payIn.sealed.length !== SEALED_LENGTH) throw new Refusal("SIDE_BAD");
  return [address(from), u32(payIn.asset), u64(payIn.amount), word(payIn.oc), bytes(payIn.sealed)];
};

export const transactArgs = (spend: Spend): xdr.ScVal[] => [spendToScVal(spend)];
export const swapArgs = (first: Spend, second: Spend): xdr.ScVal[] => [spendToScVal(first), spendToScVal(second)];

export const openExitArgs = (exit: OpenExit & { path: Hex32[]; nk: Hex32; pkHash: Hex32; exitPk: Uint8Array; signature: Uint8Array }): xdr.ScVal[] => [
  u32(exit.asset), u64(exit.amount), word(exit.rho), u32(exit.position), xdr.ScVal.scvVec(exit.path.map(word)),
  word(exit.nk), word(exit.pkHash), bytes(exit.exitPk), address(exit.to), bytes(exit.signature),
];

/** The constructor's verifying key, from the bytes of transact.vk.json. */
export function verifyingKeyToScVal(json: Uint8Array): xdr.ScVal {
  const key = JSON.parse(new TextDecoder().decode(json)) as { alpha_neg: string; beta: string; gamma_neg: string; delta_neg: string; ic: string[] };
  if (key.ic.length !== 9) throw new Refusal("VERIFYING_KEY_BAD");
  return struct({
    alpha_neg: bytes(fromHex(key.alpha_neg, 96)), beta: bytes(fromHex(key.beta, 192)),
    gamma_neg: bytes(fromHex(key.gamma_neg, 192)), delta_neg: bytes(fromHex(key.delta_neg, 192)),
    ic: xdr.ScVal.scvVec(key.ic.map((point) => bytes(fromHex(point, 96)))),
  });
}
