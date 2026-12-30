import { Keypair } from "@stellar/stellar-sdk";
import { chainEnvShape, databaseEnvShape, loadEnv } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { z } from "zod";

const secret = z.string().regex(/^S[A-Z2-7]{55}$/);

/** A bad key is reported by variable name only; the SDK's own error is discarded because it could echo input. */
function keypair(name: string, value: string): Keypair {
  try {
    return Keypair.fromSecret(value);
  } catch {
    throw new Refusal("ENV_INVALID", { invalid: name });
  }
}

export function loadExecutionEnv(source: Record<string, string | undefined> = process.env) {
  const env = loadEnv({
    ...chainEnvShape, ...databaseEnvShape,
    REGISTRY_MANIFEST_PATH: z.string().optional(), GROUP_WASM_HASHES: z.string().optional(),
    TEMPORAL_ADDRESS: z.string().optional(), RECURRING_VENUES_FILE: z.string().optional(), AGENT_SECRET_KEY: secret, EXECUTION_SOURCE_SECRET_KEY: secret,
    EXECUTION_MAX_FEE_STROOPS: z.string().regex(/^[1-9][0-9]{0,11}$/).default("10000000"),
  }, source);
  return {
    databaseUrl: env.DATABASE_URL, rpcUrl: env.STELLAR_RPC_URL, passphrase: env.STELLAR_NETWORK_PASSPHRASE,
    manifestPath: env.REGISTRY_MANIFEST_PATH,
    temporalAddress: env.TEMPORAL_ADDRESS, venuesFile: env.RECURRING_VENUES_FILE, wasmHashes: env.GROUP_WASM_HASHES, maxFeeStroops: BigInt(env.EXECUTION_MAX_FEE_STROOPS),
    agent: keypair("AGENT_SECRET_KEY", env.AGENT_SECRET_KEY),
    source: keypair("EXECUTION_SOURCE_SECRET_KEY", env.EXECUTION_SOURCE_SECRET_KEY),
  };
}
