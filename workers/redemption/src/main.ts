/**
 * Redemption keeper. Its key is only the fee source of permissionless calls (and of an unwind the member signed): it can
 * spend its own XLM and nothing else. Use an account no other service uses.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { chainEnvShape, createChainClient, databaseEnvShape, keypairEnvelopeSigner, loadEnv } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createPool, parseWasmPins, passRecorder, prepareSignedBytes } from "@sync-stellar/ledger";
import { createKeeper } from "@sync-stellar/redemption";
import { z } from "zod";

async function main(): Promise<void> {
  const env = loadEnv({
    ...chainEnvShape, ...databaseEnvShape,
    REDEMPTION_SECRET_KEY: z.string().regex(/^S[A-Z2-7]{55}$/), GROUP_WASM_HASHES: z.string().optional(),
    REDEMPTION_MAX_FEE_STROOPS: z.string().regex(/^[1-9][0-9]{0,11}$/).default("10000000"),
    REDEMPTION_INTERVAL_MS: z.string().regex(/^[1-9][0-9]{2,6}$/).default("5000"),
  });
  let key: Keypair;
  try {
    key = Keypair.fromSecret(env.REDEMPTION_SECRET_KEY);
  } catch {
    throw new Refusal("ENV_INVALID", { invalid: "REDEMPTION_SECRET_KEY" });
  }
  const pool = createPool(env.DATABASE_URL);
  await prepareSignedBytes(pool, (line) => console.log(line));
  const keeper = createKeeper({
    pool, client: createChainClient({ rpcUrl: env.STELLAR_RPC_URL, passphrase: env.STELLAR_NETWORK_PASSPHRASE }),
    signer: keypairEnvelopeSigner(key), pins: parseWasmPins(env.GROUP_WASM_HASHES),
    maxFeeStroops: BigInt(env.REDEMPTION_MAX_FEE_STROOPS), log: (line) => console.log(line),
  });
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { stopping = true; });
  const passed = passRecorder(pool, "withdrawals", Number(env.REDEMPTION_INTERVAL_MS), (line) => console.log(line));
  while (!stopping) {
    await keeper.tickAll().then(passed, () => console.log("tick failed"));
    await new Promise((done) => setTimeout(done, Number(env.REDEMPTION_INTERVAL_MS)));
  }
  await pool.end();
}

main().catch((error: unknown) => {
  console.error(error instanceof Refusal ? `refused: ${error.message} ${JSON.stringify(error.detail)}` : "redemption worker failed");
  process.exitCode = 1;
});
