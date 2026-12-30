/**
 * Sync tells the group when something needs them. A timer inside the API reads our own records and the test network and
 * writes plain system events. No AI, and no alert signs, proposes, pauses or moves anything.
 */
import { REVIEWED_POOLS, type ReviewedPool } from "@sync-stellar/asset-groups";
import { passRecorder, type Pool } from "@sync-stellar/ledger";
import { runRound, type RoundResult, type RoundSettings } from "./round.ts";
import type { WatchChain } from "./types.ts";

export * from "./types.ts";
export * from "./reader.ts";
export * from "./status.ts";
export type { RoundResult } from "./round.ts";

export interface WatchOptions {
  readonly pool: Pool;
  readonly chain: WatchChain;
  readonly reviewed?: readonly ReviewedPool[];
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly budgetMs?: number;
  readonly now?: () => Promise<number>;
  readonly log?: (line: string) => void;
  readonly beforeCommit?: RoundSettings["beforeCommit"];
}

const LOCK = "sync-stellar:watch";

export function createWatch(options: WatchOptions) {
  const { pool } = options;
  const log = options.log ?? ((line: string) => console.log(line));
  const intervalMs = options.intervalMs ?? 60_000;
  const settings: RoundSettings = {
    pool, chain: options.chain, log,
    reviewed: options.reviewed ?? REVIEWED_POOLS,
    timeoutMs: options.timeoutMs ?? 10_000,
    budgetMs: options.budgetMs ?? 45_000,
    now: options.now ?? (async () => Number((await pool.query<{ now: number }>("SELECT floor(extract(epoch FROM now()))::float8 AS now")).rows[0]!.now)),
    ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}),
  };
  const beat = passRecorder(pool, "watcher", intervalMs, log);

  /** Null when another copy of the API is doing this round. */
  async function once(): Promise<RoundResult | null> {
    const lock = await pool.connect();
    let broken = false;
    try {
      const { rows } = await lock.query<{ got: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS got", [LOCK]);
      if (!rows[0]!.got) return null;
      try {
        const result = await runRound(settings);
        if (!result.errors) beat();
        return result;
      } finally {
        await lock.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK]).catch(() => { broken = true; });
      }
    } finally {
      lock.release(broken);
    }
  }

  let running: Promise<RoundResult | null> | undefined;
  const round = () => (running ??= once().finally(() => { running = undefined; }));
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    round,
    start(): void {
      const go = () => void round().catch(() => log("watch: a round failed"));
      timer ??= setInterval(go, intervalMs);
      go();
    },
    async stop(): Promise<void> {
      clearInterval(timer);
      timer = undefined;
      await running?.catch(() => {});
    },
  };
}
