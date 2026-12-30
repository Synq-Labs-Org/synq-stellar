/** Notices about Sync itself, for the API to show. They name no group, person or amount, and never say all is well. */
import { watchTime } from "@sync-stellar/schemas";
import type { Pool } from "@sync-stellar/ledger";

const LEAVE = "Anyone can still leave with their share.";
const WORDS: Record<string, (since: string) => string> = {
  "CANNOT_CHECK:CHAIN": (since) => `Sync cannot check the test network since ${since}. Warnings about group money may be late. This says nothing about the money itself.`,
  "CANNOT_CHECK:POOL": (since) => `Sync cannot check the lending pool since ${since}. Warnings about the pool may be late. This says nothing about the money itself.`,
  "SERVICE_STOPPED:groupAgent": (since) => `The lending agent has not finished a round since ${since}. Until it does, it lends nothing and brings nothing back. ${LEAVE}`,
  "SERVICE_STOPPED:groupWithdrawals": (since) => `The service that pays queued withdrawals has not finished a round since ${since}. Queued withdrawals may wait. ${LEAVE}`,
  "SERVICE_STOPPED:marketFacts": (since) => `The recorder of the lending pool and market figures has not finished a round since ${since}. Warnings about the pool may be late. ${LEAVE}`,
};

export interface WatchStatus {
  /** OFF: the operator has not switched it on. STALE: it is on and has not finished a round lately. */
  readonly state: "OFF" | "ON" | "STALE";
  readonly notices: readonly { kind: string; since: string; words: string }[];
}

export async function watchStatus(pool: Pool): Promise<WatchStatus> {
  const { rows: on } = await pool.query<{ scope: string }>("SELECT scope FROM watch_switches WHERE is_on");
  const scopes = new Set(on.map((r) => r.scope));
  if (!scopes.has("ALL") || scopes.size === 1) return { state: "OFF", notices: [] };
  const { rows: [beat] } = await pool.query<{ fresh: boolean }>(
    "SELECT finished_at > now() - make_interval(secs => stale_after_secs) AS fresh FROM worker_passes WHERE service = 'watcher'");
  const { rows } = await pool.query<{ kind: string; subject: string; since: Date }>(
    "SELECT kind, subject, since FROM watch_episodes WHERE group_id IS NULL AND closed_at IS NULL ORDER BY since, kind, subject");
  return {
    state: beat?.fresh ? "ON" : "STALE",
    notices: rows.filter((r) => scopes.has(r.kind)).flatMap((r) => {
      const words = WORDS[`${r.kind}:${r.subject}`];
      return words ? [{ kind: r.kind, since: r.since.toISOString(), words: words(watchTime(r.since.toISOString())) }] : [];
    }),
  };
}
