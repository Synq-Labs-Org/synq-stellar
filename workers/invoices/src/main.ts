/**
 * Invoice watch: records guests' payments and transfers to receiving addresses from the testnet ledger. It holds no key
 * and sends nothing. The API runs the same pass; this is for running it apart.
 */
import { chainEnvShape, createChainClient, databaseEnvShape, loadEnv } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { invoiceWatch } from "@sync-stellar/invoices/adapters";
import { createPool, passRecorder } from "@sync-stellar/ledger";
import { z } from "zod";

async function main(): Promise<void> {
  const env = loadEnv({ ...chainEnvShape, ...databaseEnvShape, INVOICES_INTERVAL_MS: z.string().regex(/^[1-9][0-9]{2,6}$/).default("15000") });
  const pool = createPool(env.DATABASE_URL);
  const pass = invoiceWatch(pool, createChainClient({ rpcUrl: env.STELLAR_RPC_URL, passphrase: env.STELLAR_NETWORK_PASSPHRASE }));
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { stopping = true; });
  const passed = passRecorder(pool, "invoices", Number(env.INVOICES_INTERVAL_MS), (line) => console.log(line));
  while (!stopping) {
    await pass().then((problems) => { for (const problem of problems) console.log(problem); passed(); }).catch(() => console.log("pass failed"));
    await new Promise((done) => setTimeout(done, Number(env.INVOICES_INTERVAL_MS)));
  }
  await pool.end();
}

main().catch((error: unknown) => {
  console.error(error instanceof Refusal ? `refused: ${error.message} ${JSON.stringify(error.detail)}` : "invoice worker failed");
  process.exitCode = 1;
});
