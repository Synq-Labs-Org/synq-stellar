/**
 * Arrival relayer: follows attestation, mint, finalize and recovery. Its key is only the fee source of permissionless
 * calls: it can spend its own XLM and nothing else. Use an account no other service uses. It reads no pair flag, so an
 * arrival already begun is finished with every flag off.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { chainEnvShape, createChainClient, createPipeline, databaseEnvShape, keypairEnvelopeSigner, loadEnv } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createEvmSources, createArrivalChainPort, createArrivalFollower, createArrivalStore, createDepartureFollower, createGroupStatus } from "@sync-stellar/funding";
import { createExecutionStore, createPool, passRecorder, prepareSignedBytes } from "@sync-stellar/ledger";
import { createIrisClient, createMintReader } from "@sync-stellar/plugin-cctp";
import { invoiceArrivals } from "@sync-stellar/invoices/adapters";
import { z } from "zod";

async function main(): Promise<void> {
  const env = loadEnv({
    ...chainEnvShape, ...databaseEnvShape,
    ARRIVAL_RELAYER_SECRET_KEY: z.string().regex(/^S[A-Z2-7]{55}$/),
    ARRIVAL_MAX_FEE_STROOPS: z.string().regex(/^[1-9][0-9]{0,11}$/).default("10000000"),
    ARRIVAL_INTERVAL_MS: z.string().regex(/^[1-9][0-9]{2,6}$/).default("5000"),
  });
  let key: Keypair;
  try {
    key = Keypair.fromSecret(env.ARRIVAL_RELAYER_SECRET_KEY);
  } catch {
    throw new Refusal("ENV_INVALID", { invalid: "ARRIVAL_RELAYER_SECRET_KEY" });
  }
  const pool = createPool(env.DATABASE_URL);
  await prepareSignedBytes(pool, (line) => console.log(line));
  const client = createChainClient({ rpcUrl: env.STELLAR_RPC_URL, passphrase: env.STELLAR_NETWORK_PASSPHRASE });
  const pipeline = createPipeline({ client, store: createExecutionStore(pool), envelopeSigner: keypairEnvelopeSigner(key) });
  const invoices = invoiceArrivals(pool, client);
  const follower = createArrivalFollower({
    store: createArrivalStore({
      pool, networkId: client.network.networkId, invoiceStatus: (arrival) => invoices.status(arrival.claimRef!),
      groupStatus: createGroupStatus({ pool, client }),
    }),
    // Told until it has the credit: a stop in between is caught up on the next pass.
    onCredit: async (arrival, credit) => { if (arrival.intent.kind === "INVOICE") await invoices.credited(credit.claimId); },
    onUncredited: async (arrival, txHash) => { if (arrival.intent.kind === "INVOICE") await invoices.uncredited(arrival.claimRef!, txHash); },
    chain: createArrivalChainPort({ client, pipeline, source: key.publicKey(), maxFeeStroops: BigInt(env.ARRIVAL_MAX_FEE_STROOPS), db: pool }),
    source: createEvmSources(), attestations: createIrisClient(),
  });
  // Money on its way out: looked at only. Nothing here sends.
  const departures = createDepartureFollower({
    pool, client, reconcile: (id) => pipeline.reconcileById(id), attestations: createIrisClient(), mints: createMintReader(),
  });
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { stopping = true; });
  const passed = passRecorder(pool, "otherChainPayments", Number(env.ARRIVAL_INTERVAL_MS), (line) => console.log(line));
  while (!stopping) {
    await follower.tick().then(passed, () => console.log("tick failed"));
    await departures.tick().then((problems) => { for (const problem of problems) console.log(problem); }, () => console.log("departures tick failed"));
    await new Promise((done) => setTimeout(done, Number(env.ARRIVAL_INTERVAL_MS)));
  }
  await pool.end();
}

main().catch((error: unknown) => {
  console.error(error instanceof Refusal ? `refused: ${error.message} ${JSON.stringify(error.detail)}` : "arrival worker failed");
  process.exitCode = 1;
});
