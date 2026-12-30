/** The prover package (privacy/prover, WebAssembly) behind the wallet's interface. */
import type { PrivateProver, Proof, SpendProof } from "./prover.ts";

/** What the initialised module offers. */
export interface ProverModule {
  derive(input: unknown): unknown;
  oc(owner: string, rho: string): string;
  leaf(asset: number, amount: string, oc: string): string;
  nullifier(nk: string, rho: string, position: number): string;
  root(leaves: readonly string[]): string;
  path(leaves: readonly string[], position: number): unknown;
  verify(verifyingKey: Uint8Array, proof: unknown, inputs: readonly string[]): boolean;
  Prover: new (provingKey: Uint8Array) => { spend(input: unknown): unknown };
}

/** `provingKey` is fetched on the first spend only; reading and receiving need no key. */
export function proverFromModule(module: ProverModule, provingKey: () => Promise<Uint8Array>): PrivateProver {
  let loaded: Promise<InstanceType<ProverModule["Prover"]>> | undefined;
  return {
    derive: async (secrets) => module.derive(secrets) as Awaited<ReturnType<PrivateProver["derive"]>>,
    oc: async (owner, rho) => module.oc(owner, rho),
    leaf: async (asset, amount, oc) => module.leaf(asset, amount, oc),
    nullifier: async (nk, rho, position) => module.nullifier(nk, rho, position),
    root: async (leaves) => module.root(leaves),
    path: async (leaves, position) => module.path(leaves, position) as string[],
    async spend(request) {
      loaded ??= provingKey().then((key) => new module.Prover(key)).catch((error: unknown) => {
        loaded = undefined;
        throw error;
      });
      return (await loaded).spend(request) as SpendProof;
    },
    verify: async (key, proof: Proof, inputs) => module.verify(key, proof, inputs),
  };
}
