/**
 * The two loops of the collector: our test pool every minute, the real market every five. Neither waits for the
 * other. Each has its own database lock, so a second copy of the collector does nothing twice.
 */
import type { Pool } from "pg";
import type { SafeFetchOptions, TestnetPoolRpc } from "@sync-stellar/market-reader";
import { newMarketMemory, runMarketTick, type MarketDeps } from "./market.ts";
import { runPoolTick } from "./pool-tick.ts";

export interface WatcherConfig {
  readonly pool: Pool;
  readonly mainnetRpcs: MarketDeps["mainnetRpcs"];
  readonly testnetRpc: TestnetPoolRpc;
  readonly web?: SafeFetchOptions;
  readonly poolIntervalMs: number;
  readonly marketIntervalMs: number;
  /** Called after a round that read something good, never after one that only ran. */
  readonly onPoolBeat?: () => void;
  readonly onMarketBeat?: () => void;
  readonly log?: (line: string) => void;
}

export interface WatcherHandle {
  readonly stop: () => Promise<void>;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

export function startWatcher(config: WatcherConfig): WatcherHandle {
  const controller = new AbortController();
  const { signal } = controller;
  const log = config.log ?? (() => {});
  const memory = newMarketMemory();

  const loop = async (name: string, every: number, round: () => Promise<void>) => {
    while (!signal.aborted) {
      await round().catch((error: unknown) => log(`${name} round failed: ${String((error as Error)?.message ?? error).split("\n")[0]}`));
      await sleep(every, signal);
    }
  };

  const loops = [
    loop("pool", config.poolIntervalMs, async () => {
      const result = await runPoolTick(config.pool, config.testnetRpc, log, config.poolIntervalMs);
      if (result.good) config.onPoolBeat?.();
    }),
    loop("market", config.marketIntervalMs, async () => {
      const result = await runMarketTick(config.pool, {
        mainnetRpcs: config.mainnetRpcs, log, signal, intervalMs: config.marketIntervalMs,
        ...(config.web ? { web: config.web } : {}),
      }, memory);
      if (result.good.length === 0) return;
      config.onMarketBeat?.();
      log(`market: good ${result.good.join(" ")}; new rows: ${result.prices} prices, ${result.days} days, ${result.mood} mood`);
    }),
  ];

  return {
    stop: async () => {
      controller.abort();
      await Promise.allSettled(loops);
    },
  };
}
