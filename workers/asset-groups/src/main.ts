/**
 * Follows queued withdrawals of asset groups. Its key is only the fee source of permissionless calls: it can spend its
 * own XLM and nothing else. Use an account no other service uses. It runs whether or not ASSET_GROUPS is on.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { createAssetKeeper } from "@sync-stellar/asset-groups";
import { chainEnvShape, createChainClient, databaseEnvShape, keypairEnvelopeSigner, loadEnv } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createPool, passRecorder, prepareSignedBytes } from "@sync-stellar/ledger";
import { z } from "zod";

async function main(): Promise<void> {
  const env = loadEnv({
    ...chainEnvShape, ...databaseEnvShape,
    ASSET_WITHDRAWAL_SECRET_KEY: z.string().regex(/^S[A-Z2-7]{55}$/),
    ASSET_WITHDRAWAL_MAX_FEE_STROOPS: z.string().regex(/^[1-9][0-9]{0,11}$/).default("10000000"),
    ASSET_WITHDRAWAL_INTERVAL_MS: z.string().regex(/^[1-9][0-9]{2,6}$/).default("5000"),
  });
  let key: Keypair;
  try {
    key = Keypair.fromSecret(env.ASSET_WITHDRAWAL_SECRET_KEY);
  } catch {
    throw new Refusal("ENV_INVALID", { invalid: "ASSET_WITHDRAWAL_SECRET_KEY" });
  }
  const pool = createPool(env.DATABASE_URL);
  await prepareSignedBytes(pool, (line) => console.log(line));
  const keeper = createAssetKeeper({
    pool, client: createChainClient({ rpcUrl: env.STELLAR_RPC_URL, passphrase: env.STELLAR_NETWORK_PASSPHRASE }),
    signer: keypairEnvelopeSigner(key), maxFeeStroops: BigInt(env.ASSET_WITHDRAWAL_MAX_FEE_STROOPS), log: (line) => console.log(line),
  });
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { stopping = true; });
  const passed = passRecorder(pool, "groupWithdrawals", Number(env.ASSET_WITHDRAWAL_INTERVAL_MS), (line) => console.log(line));
  while (!stopping) {
    await keeper.tickAll().then(passed, () => console.log("tick failed"));
    await new Promise((done) => setTimeout(done, Number(env.ASSET_WITHDRAWAL_INTERVAL_MS)));
  }
  await pool.end();
}

main().catch((error: unknown) => {
  console.error(error instanceof Refusal ? `refused: ${error.message} ${JSON.stringify(error.detail)}` : "asset group worker failed");
  process.exitCode = 1;
});
