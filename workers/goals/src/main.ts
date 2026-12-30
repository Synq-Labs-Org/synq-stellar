/**
 * Pays full goals and sends money back from missed and cancelled ones. Its key is only the fee source of calls anyone
 * may make: it can spend its own XLM and nothing else. Use an account no other service uses. Nobody depends on it
 * (docs/EXITS.md).
 */
import { Keypair } from "@stellar/stellar-sdk";
import { chainEnvShape, createChainClient, databaseEnvShape, keypairEnvelopeSigner, loadEnv } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createGoalKeeper, createGoals, goalChain, TESTNET_GOALS } from "@sync-stellar/goals";
import { createPool, prepareSignedBytes } from "@sync-stellar/ledger";
import { z } from "zod";

async function main(): Promise<void> {
  const env = loadEnv({
    ...chainEnvShape, ...databaseEnvShape,
    GOAL_WORKER_SECRET_KEY: z.string().regex(/^S[A-Z2-7]{55}$/),
    GOAL_WORKER_MAX_FEE_STROOPS: z.string().regex(/^[1-9][0-9]{0,11}$/).default("10000000"),
    GOAL_WORKER_INTERVAL_MS: z.string().regex(/^[1-9][0-9]{2,6}$/).default("5000"),
  });
  let key: Keypair;
  try {
    key = Keypair.fromSecret(env.GOAL_WORKER_SECRET_KEY);
  } catch {
    throw new Refusal("ENV_INVALID", { invalid: "GOAL_WORKER_SECRET_KEY" });
  }
  const pool = createPool(env.DATABASE_URL);
  await prepareSignedBytes(pool, (line) => console.log(line));
  const client = createChainClient({ rpcUrl: env.STELLAR_RPC_URL, passphrase: env.STELLAR_NETWORK_PASSPHRASE });
  const goals = createGoals({ pool, chain: goalChain(client, TESTNET_GOALS), groupVault: async () => null });
  const keeper = createGoalKeeper({
    pool, client, goals, signer: keypairEnvelopeSigner(key), maxFeeStroops: BigInt(env.GOAL_WORKER_MAX_FEE_STROOPS), log: (line) => console.log(line),
  });
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { stopping = true; });
  while (!stopping) {
    await keeper.tick().catch(() => console.log("tick failed"));
    await new Promise((done) => setTimeout(done, Number(env.GOAL_WORKER_INTERVAL_MS)));
  }
  await pool.end();
}

main().catch((error: unknown) => {
  console.error(error instanceof Refusal ? `refused: ${error.message} ${JSON.stringify(error.detail)}` : "goals worker failed");
  process.exitCode = 1;
});
