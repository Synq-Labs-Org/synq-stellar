/**
 * A sign of life from each background service: when it last finished a pass. It is only ever for showing. Nothing a
 * service does waits for it or depends on it, and nothing decides about money by it.
 */
import type { Pool } from "pg";

/** The names shown to anyone, so they say what is done and nothing about how. */
export const WORKER_SERVICES = ["withdrawals", "groupWithdrawals", "otherChainPayments", "invoices", "tasks", "agent", "groupAgent", "marketFacts", "watcher"] as const;
export type WorkerService = (typeof WORKER_SERVICES)[number];

/** A pass can take minutes when it sends and waits, so silence shorter than this says nothing. */
const STALE_AFTER_SECS = 180;
/** A service that looks every second need not say so every second. */
const WRITE_EVERY_MS = 10_000;
const WRITE_WITHIN_MS = 5_000;

/** Call after each finished pass. It returns at once: the row is written on the side, and a failure is only logged. */
export function passRecorder(pool: Pool, service: WorkerService, intervalMs: number, log: (line: string) => void): () => void {
  const staleAfter = Math.max(STALE_AFTER_SECS, Math.ceil((intervalMs * 3) / 1000));
  let writing = false;
  let written = 0;
  const failed = () => log(`could not record a finished pass service=${service}`);
  return () => {
    if (writing || Date.now() - written < WRITE_EVERY_MS) return;
    writing = true;
    try {
      void pool.query({
        text: `INSERT INTO worker_passes (service, stale_after_secs) VALUES ($1, $2)
               ON CONFLICT (service) DO UPDATE SET finished_at = now(), stale_after_secs = EXCLUDED.stale_after_secs`,
        values: [service, staleAfter], query_timeout: WRITE_WITHIN_MS,
      } as { text: string; values: unknown[] })
        .then(() => { written = Date.now(); }, failed)
        .finally(() => { writing = false; });
    } catch {
      writing = false;
      failed();
    }
  };
}

export interface WorkerPass {
  readonly running: boolean;
  /** Null when it never finished a pass here. */
  readonly lastWorkedAt: string | null;
}

export async function readWorkerPasses(pool: Pool): Promise<Record<WorkerService, WorkerPass>> {
  const { rows } = await pool.query<{ service: string; finished_at: Date; running: boolean }>(
    "SELECT service, finished_at, finished_at > now() - make_interval(secs => stale_after_secs) AS running FROM worker_passes");
  return Object.fromEntries(WORKER_SERVICES.map((service) => {
    const row = rows.find((r) => r.service === service);
    return [service, { running: row?.running ?? false, lastWorkedAt: row?.finished_at.toISOString() ?? null }];
  })) as Record<WorkerService, WorkerPass>;
}
