/**
 * One round: read each group once, judge it for every kind from that one reading, and write what changed. Reads run a
 * few at a time under a time limit, so a slow node delays the watch and nothing else. Writes go one group at a time.
 */
import type { PoolClient } from "pg";
import { listReadyGroups, type AssetGroup, type ReviewedPool } from "@sync-stellar/asset-groups";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import {
  cashLow, coinName, coinsOf, DAY, exposureOf, poolSeen, proposal, refused, type Exposure, type PoolRow, type PoolSight, type Seen,
} from "./observe.ts";
import { endings, openEpisodes, step, tellHeld, type Episode } from "./store.ts";
import { POOL_KINDS, type GroupReading, type PoolNow, type WatchChain, type WatchKind } from "./types.ts";

export interface RoundSettings {
  readonly pool: Pool;
  readonly chain: WatchChain;
  readonly reviewed: readonly ReviewedPool[];
  /** Seconds, by the database's clock. */
  readonly now: () => Promise<number>;
  readonly log: (line: string) => void;
  readonly timeoutMs: number;
  readonly budgetMs: number;
  /** Tests only: after a group's cards and records are written and before they are committed. */
  readonly beforeCommit?: (group: string | null) => Promise<void>;
}

export interface RoundResult { readonly on: boolean; readonly groups: number; readonly read: number; readonly errors: number; readonly chainTrouble: boolean }

/** The services whose silence means something for a group's money or for a warning about it. */
export const WATCHED_SERVICES = ["groupAgent", "groupWithdrawals", "marketFacts"] as const;

const AT_A_TIME = 8;
/** A node whose ledger has not moved, or a chain time this far behind our clock, cannot be read for what is true now. */
const STUCK_SECS = 30;
const BEHIND_SECS = 600;
const CANNOT_AFTER = { failures: 3, secs: 150 };
/** A recorder row older than this says nothing about now. */
const ROW_FRESH_SECS = 300;

type Read = { reading: GroupReading } | { failed: "NODE" | "GROUP" };

const within = <T>(work: Promise<T>, ms: number): Promise<T> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("too slow")), ms);
  work.then(resolve, reject).finally(() => clearTimeout(timer));
});

async function switches(pool: Pool): Promise<Set<WatchKind>> {
  const { rows } = await pool.query<{ scope: string }>("SELECT scope FROM watch_switches WHERE is_on");
  const on = new Set(rows.map((r) => r.scope));
  if (!on.delete("ALL")) return new Set();
  return on as Set<WatchKind>;
}

/** Whether the node can be asked what is true now. It also lets a test chain that was reset be read again. */
async function chainTrouble(s: RoundSettings, now: number): Promise<boolean> {
  let latest;
  try {
    latest = await within(s.chain.latest(), s.timeoutMs);
  } catch {
    return true;
  }
  const { rows: [seen] } = await s.pool.query<{ ledger: string; close_secs: string; seen_at: string }>("SELECT ledger, close_secs, seen_at FROM watch_chain");
  const moved = !seen || latest.ledger > Number(seen.ledger);
  // Lower ledgers with a later time are a new chain. Lower with no later time is a node that is behind.
  const reset = !!seen && latest.ledger < Number(seen.ledger) && latest.closeSecs > Number(seen.close_secs);
  if (moved || reset) {
    await s.pool.query(
      `INSERT INTO watch_chain (ledger, close_secs, seen_at) VALUES ($1,$2,$3)
       ON CONFLICT (one) DO UPDATE SET ledger = $1, close_secs = $2, seen_at = $3`, [latest.ledger, latest.closeSecs, now]);
    if (reset) await s.pool.query("UPDATE watch_groups SET ledger = NULL, close_secs = NULL");
  }
  if (!moved && !reset && now - Number(seen!.seen_at) >= STUCK_SECS) return true;
  return now - latest.closeSecs > BEHIND_SECS;
}

async function readAll(s: RoundSettings, groups: readonly AssetGroup[]): Promise<Map<string, Read>> {
  const found = new Map<string, Read>();
  const started = Date.now();
  let next = 0;
  await Promise.all(Array.from({ length: AT_A_TIME }, async () => {
    while (next < groups.length && Date.now() - started < s.budgetMs) {
      const group = groups[next++]!;
      try {
        found.set(group.groupId, { reading: await within(s.chain.group(group), s.timeoutMs) });
      } catch (error) {
        // A group whose own contracts are not what they should be is that group's trouble, not the network's.
        const own = error instanceof Refusal && (error.code === "CAPABILITY_UNAVAILABLE" || error.code === "CONTRACT_NOT_FOUND");
        found.set(group.groupId, { failed: own ? "GROUP" : "NODE" });
      }
    }
  }));
  return found;
}

/** The recorder's two newest rows of each pool and coin, and the API's own question to the pool, asked at most once. */
async function poolSights(
  s: RoundSettings, now: number, groups: readonly AssetGroup[],
): Promise<{ sights: Map<string, PoolSight>; recorded: boolean }> {
  // Only check coins ready groups can hold; reviewed pools also list coins (e.g. wETH/wBTC) the recorder does not record.
  const needed = new Set(groups.flatMap((g) => coinsOf(g.mode).map((a) => (a === 0 ? g.usdc : g.xlm))));
  const sights = new Map<string, PoolSight>();
  let recorded = true;
  for (const { pool, codeHash, coins } of s.reviewed) {
    const watched = coins.filter((c) => needed.has(c));
    const rows = new Map<string, readonly [PoolRow, PoolRow] | null>();
    for (const coin of watched) {
      const { rows: found } = await s.pool.query<{
        code_hash: string; status: number | null; enabled: boolean | null; util_bps: number | null; free_atoms: string | null;
        backstop_ok: boolean | null; observed_at: Date;
      }>(
        `SELECT code_hash, status, enabled, util_bps, free_atoms, backstop_ok, observed_at FROM pool_snapshots
          WHERE network = 'TEST' AND pool = $1 AND coin = $2 ORDER BY observed_at DESC, id DESC LIMIT 2`, [pool, coin]);
      const [a, b] = found.map((r): PoolRow => ({
        codeHash: r.code_hash, status: r.status, enabled: r.enabled, utilBps: r.util_bps, backstopOk: r.backstop_ok,
        freeAtoms: r.free_atoms === null ? null : BigInt(r.free_atoms), observedSecs: Math.floor(r.observed_at.getTime() / 1000),
      }));
      const fresh = a && b && Math.abs(now - a.observedSecs) <= ROW_FRESH_SECS && a.observedSecs - b.observedSecs <= ROW_FRESH_SECS * 2;
      rows.set(coin, fresh ? [a, b] : null);
      // A row the recorder could read nothing into is not a check of the pool. Unreviewed code is one: it has its own card.
      const readable = a && (a.codeHash !== codeHash || (a.status !== null && a.enabled !== null && a.utilBps !== null && a.freeAtoms !== null && a.backstopOk !== null));
      if (!a || !readable || now - a.observedSecs > ROW_FRESH_SECS) recorded = false;
    }
    let asked: Promise<PoolNow | null> | undefined;
    sights.set(pool, {
      pool, reviewedCode: codeHash,
      rows: (coin) => rows.get(coin) ?? null,
      confirm: () => (asked ??= within(s.chain.pool(pool, watched), s.timeoutMs).catch(() => null)),
    });
  }
  return { sights, recorded };
}

interface Stored { ledger: string | null; read_at: string | null; failures: number; failed_since: string | null; exposure: { pool: string; asset: number }[] | null }
interface Shared {
  readonly on: Set<WatchKind>; readonly now: number; readonly trouble: boolean; readonly sights: Map<string, PoolSight>; readonly agentWorking: boolean;
}

const inSwitches = (on: Set<WatchKind>, seen: Seen) => on.has(seen.kind);

async function judge(db: PoolClient, group: AssetGroup, read: Read | undefined, round: Shared): Promise<void> {
  const { on, now, trouble } = round;
  const id = group.groupId;
  await db.query("INSERT INTO watch_groups (group_id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
  const { rows: [was] } = await db.query<Stored>("SELECT ledger, read_at, failures, failed_since, exposure FROM watch_groups WHERE group_id = $1 FOR UPDATE", [id]);
  const offered = read && "reading" in read ? read.reading : null;
  // An older reading than the last one never takes anything back.
  const reading = offered && (was!.ledger === null || offered.ledger >= Number(was!.ledger)) ? offered : null;
  const failed = !trouble && read !== undefined && reading === null;
  const failures = reading ? 0 : failed ? was!.failures + 1 : was!.failures;
  const failedSince = reading ? null : failed ? Number(was!.failed_since ?? now) : was!.failed_since === null ? null : Number(was!.failed_since);
  const exposure: Exposure[] = reading ? exposureOf(reading) : (was!.exposure ?? []).map((e) => ({ ...e, part: null }));
  await db.query(
    `UPDATE watch_groups SET ledger = coalesce($2, ledger), close_secs = coalesce($3, close_secs), tried_at = coalesce($4, tried_at),
            read_at = coalesce($5, read_at), failures = $6, failed_since = $7, exposure = $8 WHERE group_id = $1`,
    [id, reading?.ledger ?? null, reading?.closeSecs ?? null, read ? now : null, reading ? now : null, failures, failedSince,
      JSON.stringify(exposure.map(({ pool, asset }) => ({ pool, asset })))]);
  const open: Episode[] = await openEpisodes(db, id);
  const seen: Seen[] = [];

  if (on.has("AGENT_REFUSED")) {
    const { rows: [tally] } = await db.query<{ n: number; first: Date | null }>(
      `SELECT count(*)::int AS n, min(at) AS first FROM (
         SELECT at FROM watch_refusals WHERE group_id = $1 AND at > to_timestamp($2) AND NOT ('GROUP_QUARANTINED' = ANY(reasons))
         UNION ALL
         SELECT updated_at FROM executions WHERE group_id = $1 AND kind = 'ASSET_AGENT' AND state IN ('REJECTED','FAILED')
            AND updated_at > to_timestamp($2) AND coalesce(denial_code, '') NOT IN ('AGENT_OFF','EXPIRED_NONCE_UNUSED','POSTCONDITION_MISMATCH')
       ) AS refusals`, [id, now - 3600]);
    const first = tally!.first ? Math.floor(tally!.first.getTime() / 1000) : null;
    seen.push({ ...refused(tally!.n, first, now, round.agentWorking), ...(first === null ? {} : { since: first }) });
  }
  if (reading) {
    if (on.has("CASH_LOW")) seen.push(...cashLow(group.mode, reading));
    if (on.has("PROPOSAL_WAITING")) {
      const waiting = open.find((e) => e.kind === "PROPOSAL_WAITING");
      const look = proposal(reading, waiting?.facts ?? null);
      // One card for a group and a day, however many proposals it makes.
      const recent = !waiting && look.said === "TRUE" && (await db.query(
        "SELECT 1 FROM watch_episodes WHERE group_id = $1 AND kind = 'PROPOSAL_WAITING' AND opened_mark > $2", [id, look.mark - DAY])).rowCount;
      if (!recent) seen.push(look);
    }
  }

  if (on.has("CANNOT_CHECK")) {
    const silent = !trouble && ((failures >= CANNOT_AFTER.failures && failedSince !== null && now - failedSince >= CANNOT_AFTER.secs)
      // Not reached at all for a quarter of an hour, say because a round never has time for it.
      || (read === undefined && was!.read_at !== null && now - Number(was!.read_at) > FORGOT_SECS));
    seen.push({
      kind: "CANNOT_CHECK", subject: "", mark: now, needs: silent ? 1 : 2,
      said: silent ? "TRUE" : reading ? "FALSE" : "UNKNOWN",
      since: failedSince ?? (was!.read_at === null ? now : Number(was!.read_at)),
      open: () => ({ facts: {}, card: {} }), over: () => ({}),
    });
  }

  if (POOL_KINDS.some((kind) => on.has(kind))) {
    for (const [address, sight] of round.sights) {
      const there = exposure.filter((e) => e.pool === address && coinsOf(group.mode).includes(e.asset));
      if (there.length) {
        seen.push(...await poolSeen(sight, there.map((e) => ({ asset: e.asset, token: e.asset === 0 ? group.usdc : group.xlm, part: e.part }))));
      }
      if (!reading) continue;
      // What was said about a pool that no longer concerns the group ends without saying the pool is well.
      for (const old of open.filter((e) => (POOL_KINDS as readonly string[]).includes(e.kind) && e.facts.pool === address)) {
        const coin = old.subject.split(":")[1];
        if (there.some((e) => !coin || coin === coinName(e.asset, group.mode === "EURC_ONLY"))) continue;
        seen.push({ kind: old.kind as WatchKind, subject: old.subject, said: "FALSE", needs: 2, mark: reading.closeSecs, over: (facts) => ({ ...facts, over: "NO_EXPOSURE" }) });
      }
    }
  }

  if (on.has("ENDING") && reading) await endings(db, id, reading, open);
  for (const one of seen.filter((s) => inSwitches(on, s))) await step(db, id, one, open);
}
const FORGOT_SECS = 900;

/** Notices about Sync itself. One for everybody, shown by the API, and never a line in any group's chat. */
async function about(db: PoolClient, s: RoundSettings, round: Shared, recorded: boolean): Promise<void> {
  const { on, now, trouble } = round;
  const open = await openEpisodes(db, null);
  const notice = (kind: WatchKind, subject: string, said: "TRUE" | "FALSE" | "UNKNOWN", since?: number): Seen =>
    ({ kind, subject, said, needs: 2, mark: now, ...(since === undefined ? {} : { since }), open: () => ({ facts: {}, card: {} }) });
  const { rows } = await db.query<{ service: string; finished: number; stale: number }>(
    "SELECT service, floor(extract(epoch FROM finished_at))::float8 AS finished, stale_after_secs AS stale FROM worker_passes WHERE service = ANY($1)",
    [WATCHED_SERVICES]);
  const stopped = new Set(rows.filter((r) => now - r.finished > r.stale).map((r) => r.service));
  if (on.has("SERVICE_STOPPED")) {
    for (const row of rows) {
      // With the chain unreadable the recorder fails for that reason, and one notice says it.
      if (row.service === "marketFacts" && trouble) continue;
      await step(db, null, notice("SERVICE_STOPPED", row.service, stopped.has(row.service) ? "TRUE" : "FALSE", stopped.has(row.service) ? row.finished : undefined), open);
    }
  }
  if (on.has("CANNOT_CHECK")) {
    await step(db, null, notice("CANNOT_CHECK", "CHAIN", trouble ? "TRUE" : "FALSE"), open);
    if (POOL_KINDS.some((kind) => on.has(kind)) && !trouble) {
      const silentRecorder = on.has("SERVICE_STOPPED") && stopped.has("marketFacts");
      await step(db, null, notice("CANNOT_CHECK", "POOL", recorded || silentRecorder ? "FALSE" : "TRUE"), open);
    }
  }
}

export async function runRound(s: RoundSettings): Promise<RoundResult> {
  const now = await s.now();
  const on = await switches(s.pool);
  // What a switched-off kind had half seen is not kept: switched on again it starts from what is true then.
  await s.pool.query("DELETE FROM watch_pending WHERE NOT (kind = ANY($1))", [[...on]]);
  await s.pool.query("DELETE FROM watch_refusals WHERE at < to_timestamp($1)", [now - DAY]);
  if (!on.size) return { on: false, groups: 0, read: 0, errors: 0, chainTrouble: false };

  const needsChain = [...on].some((kind) => kind !== "HELD" && kind !== "AGENT_REFUSED" && kind !== "SERVICE_STOPPED");
  let trouble = needsChain && await chainTrouble(s, now);
  const groups = await listReadyGroups(s.pool);
  const { rows: tried } = await s.pool.query<{ group_id: string; tried_at: string | null }>("SELECT group_id, tried_at FROM watch_groups");
  const last = new Map(tried.map((r) => [r.group_id, Number(r.tried_at ?? 0)]));
  // The longest unread first, so that a round that runs out of time never leaves the same groups out.
  groups.sort((a, b) => (last.get(a.groupId) ?? 0) - (last.get(b.groupId) ?? 0));
  const reads = needsChain && !trouble ? await readAll(s, groups) : new Map<string, Read>();
  const nodeFailures = [...reads.values()].filter((r) => "failed" in r && r.failed === "NODE").length;
  // Most reads failing together is the network, and is said once, not once for each group.
  if (nodeFailures >= 2 && nodeFailures * 2 >= reads.size) trouble = true;

  const { sights, recorded } = await poolSights(s, now, groups);
  const { rows: [agent] } = await s.pool.query<{ working: boolean }>(
    "SELECT $1 - extract(epoch FROM finished_at) <= stale_after_secs AS working FROM worker_passes WHERE service = 'groupAgent'", [now]);
  const round: Shared = { on, now, trouble, sights, agentWorking: agent?.working ?? false };

  let errors = 0;
  const write = async (group: string | null, work: (db: PoolClient) => Promise<void>) => {
    try {
      await withTransaction(s.pool, async (db) => {
        await db.query("SET LOCAL lock_timeout = '3s'");
        // The lock every writer of this group's chat takes, taken first.
        if (group !== null) await db.query("SELECT 1 FROM groups WHERE id = $1 FOR NO KEY UPDATE", [group]);
        await work(db);
        await s.beforeCommit?.(group);
      });
    } catch (error) {
      errors++;
      // The message can quote what was being written, so only its kind is logged.
      s.log(`watch: ${group === null ? "notices" : `group ${group}`} not written (${error instanceof Error ? error.name : "error"})`);
    }
  };

  if (on.has("HELD")) {
    const { rows: held } = await s.pool.query<{ group_id: string }>(
      `SELECT DISTINCT group_id FROM executions e WHERE kind IN ('AGENT_EXECUTE','ASSET_AGENT') AND denial_code = 'POSTCONDITION_MISMATCH'
          AND NOT EXISTS (SELECT 1 FROM agent_hold_reviews r WHERE r.execution_id = e.id)`);
    for (const { group_id } of held) await write(group_id, (db) => tellHeld(db, group_id));
  }
  for (const group of groups) await write(group.groupId, (db) => judge(db, group, reads.get(group.groupId), round));
  await write(null, (db) => about(db, s, round, recorded));
  return { on: true, groups: groups.length, read: [...reads.values()].filter((r) => "reading" in r).length, errors, chainTrouble: trouble };
}
