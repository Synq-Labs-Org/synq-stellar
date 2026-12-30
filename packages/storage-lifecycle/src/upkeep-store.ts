/**
 * Durable state for the storage upkeep job. The Postgres store uses the `storage_upkeep_*` tables of
 * infra/migrations/0026_storage_upkeep.sql; the memory store has the same lock, pending-send and spend rules.
 */
import type { Observed } from "./entries.ts";

export interface UpkeepDb {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }>;
}

/**
 * UNKNOWN_OUTCOME: the time limit passed and the node no longer keeps the history that would say whether it was
 * applied. Its whole reserved cost counts as spent; it is never treated as confirmed.
 */
export type SendState = "PENDING" | "CONFIRMED" | "FAILED" | "EXPIRED" | "UNKNOWN_OUTCOME";

export interface PendingSend {
  readonly txHash: string;
  readonly source: string;
  readonly kind: "restore" | "extend";
  readonly labels: readonly string[];
  readonly keyIds: readonly string[];
  readonly xdr: string;
  readonly stroops: bigint;
  readonly maxTime: number;
  readonly state: SendState;
  readonly createdAt: Date;
}

export interface LastRun {
  readonly startedAt: Date;
  readonly status: string;
  readonly alarm: string | null;
}

export interface RunPatch {
  readonly status: string;
  readonly alarm: string | null;
  readonly detail: string | null;
  readonly latestLedger: number | null;
  readonly plannedStroops: bigint;
  readonly spentStroops: bigint;
  readonly transactions: number;
  readonly finishedAt: Date;
}

export interface UpkeepStore {
  acquireLock(owner: string, leaseSeconds: number, now: Date): Promise<boolean>;
  renewLock(owner: string, leaseSeconds: number, now: Date): Promise<boolean>;
  releaseLock(owner: string): Promise<void>;
  recordEntries(entries: readonly Observed[], latestLedger: number, now: Date): Promise<void>;
  markExtended(keyIds: readonly string[], txHash: string, now: Date): Promise<void>;
  startSend(send: Omit<PendingSend, "state" | "createdAt">, now: Date): Promise<void>;
  finishSend(txHash: string, state: SendState, now: Date): Promise<void>;
  pendingSends(): Promise<PendingSend[]>;
  spendSince(since: Date): Promise<bigint>;
  startRun(source: string, startedAt: Date): Promise<string>;
  finishRun(id: string, patch: RunPatch): Promise<void>;
  lastRun(): Promise<LastRun | null>;
  /** Entries named by a send that failed on chain or has no known outcome since `since`. */
  failedKeys(since: Date): Promise<string[]>;
  health(): Promise<StoredHealth>;
}

export interface StoredHealth {
  /** Start of the newest run that finished without an alarm. */
  readonly lastGoodRunAt: Date | null;
  readonly lastRun: LastRun | null;
  /** The exit entry closest to lapsing at its last reading, leaving out those extended since; null when there is none. */
  readonly soonestExit: { readonly label: string; readonly remaining: number; readonly observedAt: Date } | null;
  readonly pendingSends: number;
}

/** Test/fixture store. One object shared by two runners gives them the same serialisation as the database. */
export function createMemoryUpkeepStore(): UpkeepStore {
  let lock: { owner: string; expiresAt: Date } | null = null;
  const entries = new Map<string, Record<string, unknown>>();
  const sends: Array<Omit<PendingSend, "state" | "createdAt"> & { state: SendState; createdAt: Date }> = [];
  const runs: Array<{ id: string; startedAt: Date; status: string; alarm: string | null }> = [];
  let runSeq = 0;
  return {
    async acquireLock(owner, leaseSeconds, now) {
      if (lock && lock.expiresAt.getTime() > now.getTime()) return false;
      lock = { owner, expiresAt: new Date(now.getTime() + leaseSeconds * 1000) };
      return true;
    },
    async renewLock(owner, leaseSeconds, now) {
      if (!lock || lock.owner !== owner || lock.expiresAt.getTime() <= now.getTime()) return false;
      lock.expiresAt = new Date(now.getTime() + leaseSeconds * 1000);
      return true;
    },
    async releaseLock(owner) {
      if (lock?.owner === owner) lock = null;
    },
    async recordEntries(list, latestLedger, now) {
      for (const e of list) {
        const prior = entries.get(e.id);
        entries.set(e.id, {
          key_id: e.id, label: e.label, contract: e.contract, role: e.role, shared: e.shared, state: e.state,
          live_until: e.liveUntil, latest_ledger: latestLedger, remaining: e.remaining, size: e.size,
          priority: e.priority ?? null, observed_at: now,
          last_extended_at: prior?.last_extended_at ?? null, last_extended_tx: prior?.last_extended_tx ?? null,
        });
      }
    },
    async markExtended(keyIds, txHash, now) {
      for (const id of keyIds) {
        const row = entries.get(id);
        if (row) { row.last_extended_at = now; row.last_extended_tx = txHash; }
      }
    },
    async startSend(send, now) {
      if (sends.some((s) => s.txHash === send.txHash)) throw new Error("send hash already recorded");
      sends.push({ ...send, state: "PENDING", createdAt: now });
    },
    async finishSend(txHash, state) {
      const row = sends.find((s) => s.txHash === txHash);
      if (row && row.state === "PENDING") row.state = state;
    },
    async pendingSends() {
      return sends.filter((s) => s.state === "PENDING").map((s) => ({ ...s }));
    },
    async spendSince(since) {
      return sends.filter((s) => s.state !== "EXPIRED" && s.createdAt.getTime() >= since.getTime())
        .reduce((sum, s) => sum + s.stroops, 0n);
    },
    async startRun(source, startedAt) {
      void source;
      const id = String(++runSeq);
      runs.push({ id, startedAt, status: "RUNNING", alarm: null });
      return id;
    },
    async finishRun(id, patch) {
      const row = runs.find((r) => r.id === id);
      if (row) { row.status = patch.status; row.alarm = patch.alarm; }
    },
    async lastRun() {
      const row = runs.at(-1);
      return row ? { startedAt: row.startedAt, status: row.status, alarm: row.alarm } : null;
    },
    async failedKeys(since) {
      return [...new Set(sends.filter((s) => (s.state === "FAILED" || s.state === "UNKNOWN_OUTCOME") && s.createdAt.getTime() >= since.getTime())
        .flatMap((s) => s.keyIds))];
    },
    async health() {
      const last = runs.at(-1);
      const good = [...runs].reverse().find((r) => r.alarm === null && r.status !== "RUNNING");
      // An entry extended since it was read no longer has what was read.
      const rows = [...entries.values()].filter((e) => e.priority === 1 && typeof e.remaining === "number"
        && !(e.last_extended_at && (e.last_extended_at as Date) >= (e.observed_at as Date)))
        .sort((a, b) => (a.remaining as number) - (b.remaining as number));
      const soonest = rows[0];
      return {
        lastGoodRunAt: good?.startedAt ?? null,
        lastRun: last ? { startedAt: last.startedAt, status: last.status, alarm: last.alarm } : null,
        soonestExit: soonest ? { label: soonest.label as string, remaining: soonest.remaining as number, observedAt: soonest.observed_at as Date } : null,
        pendingSends: sends.filter((s) => s.state === "PENDING").length,
      };
    },
  };
}

const CHUNK = 100;

/** Postgres store. Every method uses the caller's clock for testable lease and period boundaries. */
export function createPostgresUpkeepStore(db: UpkeepDb): UpkeepStore {
  const execute = async (text: string, values?: unknown[]) => db.query(text, values);
  const lastRun = async (): Promise<LastRun | null> => {
    const { rows } = await execute("SELECT started_at, status, alarm FROM storage_upkeep_runs ORDER BY id DESC LIMIT 1");
    const r = rows[0] as { started_at: Date | string; status: string; alarm: string | null } | undefined;
    return r ? { startedAt: new Date(r.started_at), status: r.status, alarm: r.alarm } : null;
  };
  return {
    async acquireLock(owner, leaseSeconds, now) {
      const expires = new Date(now.getTime() + leaseSeconds * 1000);
      const result = await execute(
        `INSERT INTO storage_upkeep_lock (id, owner, expires_at) VALUES (1, $1, $2)
         ON CONFLICT (id) DO UPDATE SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at
         WHERE storage_upkeep_lock.expires_at <= $3
         RETURNING owner`, [owner, expires, now]);
      return result.rows.length === 1 && (result.rows[0] as { owner: string }).owner === owner;
    },
    async renewLock(owner, leaseSeconds, now) {
      const expires = new Date(now.getTime() + leaseSeconds * 1000);
      const result = await execute(
        `UPDATE storage_upkeep_lock SET expires_at = $3 WHERE id = 1 AND owner = $1 AND expires_at > $2 RETURNING owner`,
        [owner, now, expires]);
      return result.rows.length === 1;
    },
    async releaseLock(owner) {
      await execute("DELETE FROM storage_upkeep_lock WHERE id = 1 AND owner = $1", [owner]);
    },
    async recordEntries(list, latestLedger, now) {
      const unique = [...new Map(list.map((e) => [e.id, e])).values()];
      for (let i = 0; i < unique.length; i += CHUNK) {
        const part = unique.slice(i, i + CHUNK);
        const values: unknown[] = [];
        const rows = part.map((e, j) => {
          const p = j * 12;
          values.push(e.id, e.label, e.contract, e.role, e.shared, e.state, e.liveUntil, latestLedger, e.remaining, e.size,
            e.priority ?? null, now);
          return `(${Array.from({ length: 12 }, (_, k) => `$${p + k + 1}`).join(",")})`;
        });
        await execute(
          `INSERT INTO storage_upkeep_entries
             (key_id, label, contract, role, shared, state, live_until, latest_ledger, remaining, size, priority, observed_at)
           VALUES ${rows.join(",")}
           ON CONFLICT (key_id) DO UPDATE SET
             label = EXCLUDED.label, contract = EXCLUDED.contract, role = EXCLUDED.role, shared = EXCLUDED.shared,
             state = EXCLUDED.state, live_until = EXCLUDED.live_until, latest_ledger = EXCLUDED.latest_ledger,
             remaining = EXCLUDED.remaining, size = EXCLUDED.size, priority = EXCLUDED.priority,
             observed_at = EXCLUDED.observed_at`, values);
      }
      await execute("DELETE FROM storage_upkeep_entries WHERE observed_at < $1", [new Date(now.getTime() - 7 * 86_400_000)]);
    },
    async markExtended(keyIds, txHash, now) {
      if (!keyIds.length) return;
      await execute("UPDATE storage_upkeep_entries SET last_extended_at = $3, last_extended_tx = $2 WHERE key_id = ANY($1::text[])",
        [keyIds, txHash, now]);
    },
    async startSend(send, now) {
      await execute(
        `INSERT INTO storage_upkeep_sends
           (tx_hash, source, kind, labels, key_ids, xdr, stroops, max_time, state, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9,$9)`,
        [send.txHash, send.source, send.kind, send.labels, send.keyIds, send.xdr, send.stroops.toString(), send.maxTime, now]);
    },
    async finishSend(txHash, state, now) {
      await execute(
        `UPDATE storage_upkeep_sends SET state = $2, updated_at = $3, resolved_at = $3
         WHERE tx_hash = $1 AND state = 'PENDING'`, [txHash, state, now]);
    },
    async pendingSends() {
      const { rows } = await execute(
        `SELECT tx_hash, source, kind, labels, key_ids, xdr, stroops::text AS stroops, max_time, state, created_at
         FROM storage_upkeep_sends WHERE state = 'PENDING' ORDER BY id`);
      return rows.map((raw) => {
        const r = raw as { tx_hash: string; source: string; kind: "restore" | "extend"; labels: string[]; key_ids: string[]; xdr: string;
          stroops: string; max_time: string | number; state: SendState; created_at: Date | string };
        return {
          txHash: r.tx_hash, source: r.source, kind: r.kind, labels: r.labels ?? [], keyIds: r.key_ids ?? [], xdr: r.xdr,
          stroops: BigInt(r.stroops), maxTime: Number(r.max_time), state: r.state, createdAt: new Date(r.created_at),
        };
      });
    },
    async spendSince(since) {
      const { rows } = await execute(
        "SELECT COALESCE(sum(stroops), 0)::text AS total FROM storage_upkeep_sends WHERE state <> 'EXPIRED' AND created_at >= $1", [since]);
      return BigInt((rows[0] as { total: string } | undefined)?.total ?? "0");
    },
    async startRun(source, startedAt) {
      const { rows } = await execute(
        "INSERT INTO storage_upkeep_runs (source, started_at, status) VALUES ($1, $2, 'RUNNING') RETURNING id::text AS id", [source, startedAt]);
      return (rows[0] as { id: string }).id;
    },
    async finishRun(id, patch) {
      await execute(
        `UPDATE storage_upkeep_runs SET finished_at = $2, status = $3, alarm = $4, detail = $5, latest_ledger = $6,
           planned_stroops = $7, spent_stroops = $8, transactions = $9 WHERE id = $1::bigint`,
        [id, patch.finishedAt, patch.status, patch.alarm, patch.detail, patch.latestLedger, patch.plannedStroops.toString(),
          patch.spentStroops.toString(), patch.transactions]);
    },
    lastRun,
    async failedKeys(since) {
      const { rows } = await execute(
        `SELECT DISTINCT unnest(key_ids) AS key_id FROM storage_upkeep_sends
         WHERE state IN ('FAILED','UNKNOWN_OUTCOME') AND created_at >= $1`, [since]);
      return rows.map((r) => (r as { key_id: string }).key_id);
    },
    async health() {
      const good = (await execute(
        "SELECT started_at FROM storage_upkeep_runs WHERE alarm IS NULL AND status <> 'RUNNING' ORDER BY id DESC LIMIT 1")).rows[0] as
        { started_at: Date | string } | undefined;
      const soonest = (await execute(
        `SELECT label, remaining, observed_at FROM storage_upkeep_entries
         WHERE priority = 1 AND remaining IS NOT NULL AND (last_extended_at IS NULL OR last_extended_at < observed_at)
         ORDER BY remaining, key_id LIMIT 1`)).rows[0] as
        { label: string; remaining: string | number; observed_at: Date | string } | undefined;
      const pending = (await execute("SELECT count(*)::int AS n FROM storage_upkeep_sends WHERE state = 'PENDING'")).rows[0] as { n: number };
      return {
        lastGoodRunAt: good ? new Date(good.started_at) : null,
        lastRun: await lastRun(),
        soonestExit: soonest ? { label: soonest.label, remaining: Number(soonest.remaining), observedAt: new Date(soonest.observed_at) } : null,
        pendingSends: pending.n,
      };
    },
  };
}

