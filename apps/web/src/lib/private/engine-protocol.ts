import type { PrivateProver } from "@sync-stellar/private-wallet/prover";

export type EngineCall = { id: number; method: keyof PrivateProver; args: unknown[] };
export type EngineReply =
  | { id: number; value: unknown }
  | { id: number; error: true }
  /** The big key is being fetched: how much of it has arrived, from 0 to 1. */
  | { progress: number };
