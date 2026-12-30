/**
 * Money is an asset identity and a canonical string of atoms. An asset is never a ticker: its ID names the network, the
 * reset epoch, the issuer, the contract and the decimals, so two things that differ in any of them never add up.
 * Browser-safe: nothing here imports node.
 */
import { addAtoms, formatAtoms, parseAtoms, parseDecimal, subAtoms } from "./amount.ts";
import { Refusal } from "./refusal.ts";

export type NetworkKind = "STELLAR" | "EVM" | "SOLANA";

export interface NetworkRef {
  readonly kind: NetworkKind;
  /** The chain ID, or for Stellar the SHA-256 of the network passphrase in hex. */
  readonly id: string;
  /** Changes when a test network is reset: nothing read before a reset is true after it. */
  readonly epoch: string;
  readonly environment: "TESTNET";
  readonly cctpDomain?: number;
}

export type AssetKind = "NATIVE" | "STELLAR_ISSUED" | "EVM_TOKEN" | "SPL_TOKEN";

export interface AssetIdentity {
  readonly network: NetworkKind;
  readonly networkId: string;
  readonly epoch: string;
  readonly symbol: string;
  readonly kind: AssetKind;
  /** The issuing account of an issued Stellar asset; absent otherwise. */
  readonly issuer?: string;
  /** The Stellar Asset Contract, token contract or mint. */
  readonly contract: string;
  readonly decimals: number;
}

export interface AssetRef extends AssetIdentity { readonly id: string }

export interface Money { readonly assetId: string; readonly atoms: string }

export interface AccountRef {
  readonly networkId: string;
  readonly address: string;
  readonly kind: "CLASSIC_G" | "CONTRACT_C" | "EVM" | "SOLANA";
}

const PART = /^[A-Za-z0-9]+$/;

/** `stellar:<networkId>:<epoch>:<symbol>[-<issuer>]:<contract>:<decimals>`. */
export function assetId(a: AssetIdentity): string {
  const parts = [a.networkId, a.epoch, a.symbol, a.contract, ...(a.issuer === undefined ? [] : [a.issuer])];
  const issued = a.kind === "STELLAR_ISSUED";
  if (parts.some((p) => typeof p !== "string" || !PART.test(p)) || issued !== (a.issuer !== undefined)
    || !Number.isInteger(a.decimals) || a.decimals < 0 || a.decimals > 38) {
    throw new Refusal("ASSET_UNKNOWN");
  }
  return [a.network.toLowerCase(), a.networkId, a.epoch, a.issuer === undefined ? a.symbol : `${a.symbol}-${a.issuer}`, a.contract, a.decimals].join(":");
}

export const defineAsset = (identity: AssetIdentity): AssetRef => Object.freeze({ ...identity, id: assetId(identity) });

export function money(asset: AssetRef, atoms: bigint): Money {
  return { assetId: asset.id, atoms: formatAtoms(atoms, 0) };
}

/**
 * The atoms of an untrusted value that must be money of `asset`. A number, an extra field, another asset (another
 * network, issuer, contract or decimals) or anything but a canonical string within i128 is refused.
 */
export function atomsOf(value: unknown, asset: AssetRef): bigint {
  const m = value as Partial<Money> | null;
  if (typeof m !== "object" || m === null || Object.keys(m).sort().join() !== "assetId,atoms") throw new Refusal("AMOUNT_NOT_CANONICAL");
  if (m.assetId !== asset.id) throw new Refusal("ASSET_MISMATCH");
  return parseAtoms(m.atoms as string);
}

/** The same for an amount that must move something. */
export function positiveAtomsOf(value: unknown, asset: AssetRef): bigint {
  const atoms = atomsOf(value, asset);
  if (atoms === 0n) throw new Refusal("ZERO_AMOUNT");
  return atoms;
}

function both(a: Money, b: Money): [bigint, bigint] {
  if (a.assetId !== b.assetId) throw new Refusal("ASSET_MISMATCH");
  return [parseAtoms(a.atoms), parseAtoms(b.atoms)];
}

export function addMoney(a: Money, b: Money): Money {
  return { assetId: a.assetId, atoms: addAtoms(...both(a, b)).toString() };
}

export function subMoney(a: Money, b: Money): Money {
  return { assetId: a.assetId, atoms: subAtoms(...both(a, b)).toString() };
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  const [x, y] = both(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** What a person typed, such as "1.25". More digits than the asset has are refused, never rounded. */
export function moneyFromDecimal(asset: AssetRef, text: string): Money {
  return money(asset, parseDecimal(text, asset.decimals));
}

export function formatMoney(value: Money, asset: AssetRef): string {
  return formatAtoms(atomsOf(value, asset), asset.decimals);
}
