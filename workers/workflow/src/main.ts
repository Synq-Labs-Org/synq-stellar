/** Funding and execution workflows. Holds the relayer fee key for permissionless funding calls, never the agent key. */
import { Keypair } from "@stellar/stellar-sdk";
import { chainEnvShape, createChainClient, createPipeline, databaseEnvShape, keypairEnvelopeSigner, loadEnv } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createArcSource, createFunding, createStellarPort, DEFAULT_FUNDING_LIMITS } from "@sync-stellar/funding";
import { configured, createExecutionStore, createPool, DEFAULT_RETENTION_DAYS, parseWasmPins, passRecorder, prepareSignedBytes, pruneExpired } from "@sync-stellar/ledger";
import { createAccountFollower, TESTNET_SMART_ACCOUNT } from "@sync-stellar/identity";
import { checkRoute, createEvmReader, createIrisClient, STELLAR } from "@sync-stellar/plugin-cctp";
import { z } from "zod";
import { createActivities } from "./activities.ts";
import { upkeepChore } from "../../../packages/storage-lifecycle/src/index.ts";
import { connectClient, startExecution, startFunding, TASK_QUEUE } from "./client.ts";
import { closeAbandoned, dispatchWork, reconcileOpen, recordDeposits, syncGroups, watchTransfers } from "./dispatch.ts";
import { createWorker } from "./worker.ts";

async function main(): Promise<void> {
  const env = loadEnv({
    ...chainEnvShape, ...databaseEnvShape, TEMPORAL_ADDRESS: z.string(),
    RELAYER_SECRET_KEY: z.string().regex(/^S[A-Z2-7]{55}$/), GROUP_WASM_HASHES: z.string().optional(),
    TEMPORAL_TASK_QUEUE: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).default(TASK_QUEUE),
    RELAYER_MAX_FEE_STROOPS: z.string().regex(/^[1-9][0-9]{0,11}$/).default("10000000"),
  });
  let relayer: Keypair;
  try {
    relayer = Keypair.fromSecret(env.RELAYER_SECRET_KEY);
  } catch {
    throw new Refusal("ENV_INVALID", { invalid: "RELAYER_SECRET_KEY" });
  }
  const client = createChainClient({ rpcUrl: env.STELLAR_RPC_URL, passphrase: env.STELLAR_NETWORK_PASSPHRASE });
  const pool = createPool(env.DATABASE_URL);
  const log = (line: string) => console.log(line);
  await prepareSignedBytes(pool, log);
  const retention = configured("RETENTION_DAYS", DEFAULT_RETENTION_DAYS);
  const store = createExecutionStore(pool);
  const pipeline = createPipeline({ client, store, envelopeSigner: keypairEnvelopeSigner(relayer) });
  const evm = createEvmReader();
  const now = () => Math.floor(Date.now() / 1000);
  const funding = createFunding(pool, {
    stellar: createStellarPort({ client, pipeline, source: relayer.publicKey(), maxFeeStroops: BigInt(env.RELAYER_MAX_FEE_STROOPS), db: pool }),
    source: createArcSource(), attestations: createIrisClient(), route: () => checkRoute(evm, client),
    receiverWasmHash: parseWasmPins(env.GROUP_WASM_HASHES)["deposit-receiver"], now,
  }, configured("FUNDING_LIMITS", DEFAULT_FUNDING_LIMITS));
  const { worker, close } = await createWorker({ address: env.TEMPORAL_ADDRESS, activities: createActivities({ pool, funding, now }), taskQueue: env.TEMPORAL_TASK_QUEUE });
  const temporal = await connectClient(env.TEMPORAL_ADDRESS);
  const starters = {
    funding: (intentId: string) => startFunding(temporal.client, intentId, env.TEMPORAL_TASK_QUEUE),
    execution: (actionKey: string) => startExecution(temporal.client, actionKey, env.TEMPORAL_TASK_QUEUE),
  };
  const followAccounts = createAccountFollower({ pool, client, webauthnVerifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, log });
  // Off unless STORAGE_UPKEEP_ENABLED; it pays from its own account, never the relayer.
  const upkeep = upkeepChore(pool, { log, overrides: { forbiddenSources: [relayer.publicKey()] } });
  let stopping = false;
  let pruned = 0;
  let followed = 0;
  const passed = passRecorder(pool, "tasks", 2000, log);
  const chores = (async () => {
    while (!stopping) {
      for (const chore of [
        () => dispatchWork(pool, starters, log), () => reconcileOpen(pool, (id) => pipeline.reconcileById(id), log), () => closeAbandoned(pool, store, log),
        () => syncGroups(pool, client, log), () => watchTransfers(pool, client, funding, STELLAR.usdc, log),
        () => recordDeposits(pool, funding, log),
        // Removed passkeys: ends their sessions even when no request of the member's would have noticed.
        async () => {
          if (Date.now() - followed < 15_000) return;
          followed = Date.now();
          await followAccounts();
        },
        () => funding.retryRecoveries(),
        upkeep,
        async () => {
          if (Date.now() - pruned < 3_600_000) return;
          await pruneExpired(pool, retention);
          // Rows a process without a key, or a start during a database outage, may have left in plaintext.
          await prepareSignedBytes(pool, log);
          pruned = Date.now();
        },
      ]) {
        try {
          await chore();
        } catch (error) {
          log(`chore failed ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`);
        }
      }
      passed();
      await new Promise((done) => setTimeout(done, 2000));
    }
  })();
  await worker.run(); // returns after SIGINT or SIGTERM
  stopping = true;
  await chores;
  await temporal.close();
  await close();
  await pool.end();
}

main().catch((error: unknown) => {
  console.error(error instanceof Refusal ? `refused: ${error.message} ${JSON.stringify(error.detail)}` : "workflow worker failed");
  process.exitCode = 1;
});
