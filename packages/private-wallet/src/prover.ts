/**
 * What the wallet needs from the prover package (spec section 7). The wallet has no hash of its own for notes, the tree
 * or signatures: all of them come from here. 32-byte values are 64 hex characters, amounts are decimal strings.
 */
import type { Hex32 } from "./bytes.ts";

export interface ProverSecrets { nk64: string; spend64: string; exitPk: Hex32 }
export interface Derived { nk: Hex32; spendPublic: { x: Hex32; y: Hex32 }; pkHash: Hex32; owner: Hex32 }
export interface Proof { a: string; b: string; c: string }
export interface ProverInput { amount: string; rho: Hex32; position: number; path: Hex32[] }
export interface SpendRequest extends ProverSecrets {
  asset: number;
  inputs: [ProverInput | null, ProverInput | null];
  outputs: [{ amount: string; oc: Hex32 }, { amount: string; oc: Hex32 }];
  pubOut: string;
  pubAsset: number;
  root: Hex32;
  ext: Hex32;
}
/** `inputs`: root, nf1, nf2, cm1, cm2, pub_out, pub_asset. */
export interface SpendProof { proof: Proof; inputs: Hex32[] }

export interface PrivateProver {
  derive(secrets: ProverSecrets): Promise<Derived>;
  oc(owner: Hex32, rho: Hex32): Promise<Hex32>;
  leaf(asset: number, amount: string, oc: Hex32): Promise<Hex32>;
  nullifier(nk: Hex32, rho: Hex32, position: number): Promise<Hex32>;
  root(leaves: readonly Hex32[]): Promise<Hex32>;
  path(leaves: readonly Hex32[], position: number): Promise<Hex32[]>;
  spend(request: SpendRequest): Promise<SpendProof>;
  /** `inputs`: the seven above and then ext. */
  verify(verifyingKey: Uint8Array, proof: Proof, inputs: readonly Hex32[]): Promise<boolean>;
}
