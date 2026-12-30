/**
 * The collector: reads public facts about real coins (main network, read only) and our testnet lending pool, and
 * writes only the market record tables. It holds no key and refuses to start if it is given one.
 */
import { z } from "zod";
import { createMainnetRpc, createTestnetPoolRpc, MAINNET_RPCS, TESTNET_RPC } from "@sync-stellar/market-reader";
import { connectAsWatcher } from "./db.ts";
import { assertNoSigningKeys, SigningKeyRefusedError } from "./env-guard.ts";
import { startWatcher } from "./loops.ts";

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  /** The testnet node. The two main-network nodes are pinned in code. */
  STELLAR_RPC_URL: z.url().default(TESTNET_RPC),
  WATCHER_POOL_INTERVAL_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
  WATCHER_MARKET_INTERVAL_MS: z.coerce.number().int().min(5000).max(1_200_000).default(300_000),
});

const log = (line: string) => console.log(`[watcher] ${line}`);

async function main(): Promise<void> {
  assertNoSigningKeys(process.env);
  const env = EnvSchema.parse(process.env);
  const pool = await connectAsWatcher(env.DATABASE_URL, log);
  const node = (url: string) => ({ label: new URL(url).hostname, server: createMainnetRpc(url) });

  const handle = startWatcher({
    pool,
    mainnetRpcs: [node(MAINNET_RPCS[0]), node(MAINNET_RPCS[1])],
    testnetRpc: createTestnetPoolRpc(env.STELLAR_RPC_URL),
    poolIntervalMs: env.WATCHER_POOL_INTERVAL_MS,
    marketIntervalMs: env.WATCHER_MARKET_INTERVAL_MS,
    log,
  });
  log("started");

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    log("stopping");
    void handle.stop().finally(() => pool.end());
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  // A refused key is named by its variable, never by its value.
  console.error(error instanceof SigningKeyRefusedError
    ? error.message
    : `watcher failed: ${String((error as Error)?.message ?? error).split("\n")[0]}`);
  process.exitCode = 1;
});
