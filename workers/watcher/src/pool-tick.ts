/** One round of reading our test pool: a row for each coin, its day's roll-up, and the 14-day tidy-up. */
import type { Pool } from "pg";
import { BLEND_TESTNET_PIN, readTestnetPoolSnapshots, type PoolSnapshotRow, type TestnetPoolRpc } from "@sync-stellar/market-reader";
import {
  markSourceGood, POOL_LOCK_KEY, prunePoolSnapshots, readLatestPoolSeries, readSwitches, storePoolSnapshotAndRollup,
  withTryAdvisoryLock,
} from "./store.ts";

export interface PoolTickResult {
  readonly acquired: boolean;
  readonly stored: number;
  /** Every figure of every coin was read from the reviewed pool. */
  readonly good: boolean;
}

const complete = (r: PoolSnapshotRow): boolean =>
  r.codeHash === BLEND_TESTNET_PIN.poolWasmHash
  && [r.status, r.bRate, r.dRate, r.bSupply, r.dSupply, r.apr7, r.cashAtoms, r.backstopTokens].every((v) => v !== null);

export async function runPoolTick(
  pool: Pool, testnetRpc: TestnetPoolRpc, log: (line: string) => void, intervalMs = 60_000,
): Promise<PoolTickResult> {
  const locked = await withTryAdvisoryLock(pool, POOL_LOCK_KEY, async (client) => {
    if (!(await readSwitches(client))("pool")) return { stored: 0, good: false };
    const previous = await readLatestPoolSeries(client, BLEND_TESTNET_PIN.pool);
    const rows = await readTestnetPoolSnapshots(testnetRpc, { previous });
    if (rows.some((r) => r.codeHash !== BLEND_TESTNET_PIN.poolWasmHash)) {
      log("the pool's code is not the reviewed one: nothing is read from it");
    }
    let stored = 0;
    for (const row of rows) {
      if (await storePoolSnapshotAndRollup(client, row)) stored++;
    }
    const seen = rows[0];
    if (!seen) return { stored, good: false };
    const at = Math.floor(seen.observedAt.getTime() / 1000);
    await prunePoolSnapshots(client, at);
    const good = rows.every(complete);
    if (good) await markSourceGood(client, "pool", BigInt(at), Math.max(300, Math.ceil((intervalMs * 3) / 1000)));
    return { stored, good };
  });
  return locked.acquired ? { acquired: true, ...locked.value } : { acquired: false, stored: 0, good: false };
}
