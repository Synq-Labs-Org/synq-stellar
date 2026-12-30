/**
 * The agent for asset groups, as its own process: the workflow worker never holds an agent key. Unless ASSET_AGENT=1 it
 * plans and signs nothing; it still looks up what was already sent. Its two accounts must be the service's own.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { Keypair } from "@stellar/stellar-sdk";
import { createAssetAgent, rulesPlanner } from "@sync-stellar/asset-agent";
import { chainEnvShape, createChainClient, databaseEnvShape, loadEnv } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createPool, passRecorder, prepareSignedBytes } from "@sync-stellar/ledger";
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

async function main(): Promise<void> {
  const env = loadEnv({
    ...chainEnvShape, ...databaseEnvShape,
    ASSET_AGENT: z.string().optional(),
    ASSET_AGENT_SECRET_KEY: secret,
    ASSET_AGENT_SOURCE_SECRET_KEY: secret,
    ASSET_AGENT_MAX_FEE_STROOPS: z.string().regex(/^[1-9][0-9]{0,11}$/).default("10000000"),
    ASSET_AGENT_INTERVAL_MS: z.string().regex(/^[1-9][0-9]{3,6}$/).default("30000"),
  });
  const pool = createPool(env.DATABASE_URL);
  await prepareSignedBytes(pool, (line) => console.log(line));
  const agent = createAssetAgent({
    pool, client: createChainClient({ rpcUrl: env.STELLAR_RPC_URL, passphrase: env.STELLAR_NETWORK_PASSPHRASE }),
    enabled: env.ASSET_AGENT === "1", planner: rulesPlanner,
    agent: keypair("ASSET_AGENT_SECRET_KEY", env.ASSET_AGENT_SECRET_KEY),
    source: keypair("ASSET_AGENT_SOURCE_SECRET_KEY", env.ASSET_AGENT_SOURCE_SECRET_KEY),
    maxFeeStroops: BigInt(env.ASSET_AGENT_MAX_FEE_STROOPS), log: (line) => console.log(line),
  });
  let stopping = false;
  // Stopping ends the wait between passes, so that Ctrl-C does not take half a minute.
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { stopping = true; stop.abort(); });
  const passed = passRecorder(pool, "groupAgent", Number(env.ASSET_AGENT_INTERVAL_MS), (line) => console.log(line));
  while (!stopping) {
    await agent.tickAll().then(passed, () => console.log("tick failed"));
    await sleep(Number(env.ASSET_AGENT_INTERVAL_MS), undefined, { signal: stop.signal }).catch(() => {});
  }
  await pool.end();
}

main().catch((error: unknown) => {
  console.error(error instanceof Refusal ? `refused: ${error.message} ${JSON.stringify(error.detail)}` : "asset agent worker failed");
  process.exitCode = 1;
});
