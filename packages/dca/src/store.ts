/** Schedule and slot rows in Postgres. One row per (schedule, slot), and one row per action key. */
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool, type Queryable } from "@sync-stellar/ledger";
import { validateSchedule, type DcaSchedule } from "./schedule.ts";

export async function migrateDca(pool: Pool): Promise<void> {
  await withTransaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('sync-dca-migrate'))");
    await db.query(`CREATE TABLE IF NOT EXISTS dca_schedules (
      id text PRIMARY KEY,
      body jsonb NOT NULL,
      status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CANCELLED','COMPLETED')),
      reason text,
      updated_at timestamptz NOT NULL DEFAULT now())`);
    await db.query(`CREATE TABLE IF NOT EXISTS dca_slots (
      schedule_id text NOT NULL REFERENCES dca_schedules (id),
      slot integer NOT NULL CHECK (slot >= 0),
      action_key text NOT NULL UNIQUE,
      state text NOT NULL CHECK (state IN ('CLAIMED','FILLED','FAILED','SKIPPED')),
      amount numeric(39,0) NOT NULL,
      order_body jsonb,
      reason text,
      tx_hash text,
      received numeric(39,0),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (schedule_id, slot),
      CHECK (state <> 'CLAIMED' OR order_body IS NOT NULL))`);
  });
}

export type ScheduleStatus = "ACTIVE" | "CANCELLED" | "COMPLETED";
export type SlotState = "CLAIMED" | "FILLED" | "FAILED" | "SKIPPED";

/** What was quoted when the slot was claimed. A retry uses exactly this. */
export interface SlotOrder {
  readonly amount: bigint;
  readonly minOut: bigint;
  readonly minEffect: bigint;
  readonly deadline: number;
}

export interface SlotRow {
  readonly slot: number;
  readonly actionKey: string;
  readonly state: SlotState;
  readonly amount: bigint;
  readonly order: SlotOrder | null;
  readonly reason: string | null;
  readonly txHash: string | null;
  readonly received: bigint | null;
}

interface Stored {
  body: Record<string, unknown>;
  status: ScheduleStatus;
  reason: string | null;
}

const BIG = ["amountPerSlot", "budget"] as const;
const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x));

function fromJson(body: Record<string, unknown>): DcaSchedule {
  const copy = { ...body };
  for (const field of BIG) copy[field] = BigInt(copy[field] as string);
  return copy as unknown as DcaSchedule;
}

/** Idempotent. The same id with a different body is refused: a change is a new schedule. */
export async function createSchedule(pool: Pool, schedule: DcaSchedule): Promise<void> {
  validateSchedule(schedule);
  await pool.query("INSERT INTO dca_schedules (id, body) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [schedule.id, json(schedule)]);
  const stored = await readSchedule(pool, schedule.id);
  const canonical = (s: DcaSchedule) => json(Object.fromEntries(Object.entries(s).sort(([a], [b]) => (a < b ? -1 : 1))));
  if (canonical(stored.schedule) !== canonical(schedule)) throw new Refusal("SCHEDULE_CONFLICT", { id: schedule.id });
}

export async function readSchedule(db: Queryable, id: string, lock = false) {
  const { rows } = await db.query<Stored>(`SELECT body, status, reason FROM dca_schedules WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id]);
  const row = rows[0];
  if (!row) throw new Refusal("SCHEDULE_UNKNOWN", { id });
  return { schedule: fromJson(row.body), status: row.status, reason: row.reason };
}

export async function endSchedule(db: Queryable, id: string, status: "CANCELLED" | "COMPLETED", reason: string): Promise<void> {
  await db.query("UPDATE dca_schedules SET status = $2, reason = $3, updated_at = now() WHERE id = $1 AND status = 'ACTIVE'", [id, status, reason]);
}

interface Row {
  slot: number; action_key: string; state: SlotState; amount: string; order_body: Record<string, string> | null;
  reason: string | null; tx_hash: string | null; received: string | null;
}

const toRow = (r: Row): SlotRow => ({
  slot: r.slot, actionKey: r.action_key, state: r.state, amount: BigInt(r.amount), reason: r.reason, txHash: r.tx_hash,
  received: r.received === null ? null : BigInt(r.received),
  order: r.order_body === null ? null : {
    amount: BigInt(r.order_body.amount!), minOut: BigInt(r.order_body.minOut!), minEffect: BigInt(r.order_body.minEffect!),
    deadline: Number(r.order_body.deadline),
  },
});

export async function readSlots(db: Queryable, scheduleId: string): Promise<SlotRow[]> {
  const { rows } = await db.query<Row>("SELECT * FROM dca_slots WHERE schedule_id = $1 ORDER BY slot", [scheduleId]);
  return rows.map(toRow);
}

export async function readSlot(db: Queryable, scheduleId: string, slot: number): Promise<SlotRow | null> {
  const { rows } = await db.query<Row>("SELECT * FROM dca_slots WHERE schedule_id = $1 AND slot = $2", [scheduleId, slot]);
  return rows[0] ? toRow(rows[0]) : null;
}

export async function insertSlot(
  db: Queryable, scheduleId: string, slot: number, actionKey: string,
  row: { state: "CLAIMED"; order: SlotOrder } | { state: "SKIPPED"; reason: string },
): Promise<void> {
  const claimed = row.state === "CLAIMED";
  await db.query(
    `INSERT INTO dca_slots (schedule_id, slot, action_key, state, amount, order_body, reason) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (schedule_id, slot) DO NOTHING`,
    [scheduleId, slot, actionKey, row.state, claimed ? row.order.amount.toString() : "0", claimed ? json(row.order) : null,
      claimed ? null : row.reason]);
}

/** Only a CLAIMED slot moves; a finished one never changes. */
export async function updateSlot(
  db: Queryable, scheduleId: string, slot: number,
  next: { state: SlotState; reason?: string | null; txHash?: string | null; received?: bigint | null },
): Promise<void> {
  await db.query(
    `UPDATE dca_slots SET state = $3, reason = $4, tx_hash = COALESCE($5, tx_hash), received = $6, updated_at = now()
     WHERE schedule_id = $1 AND slot = $2 AND state = 'CLAIMED'`,
    [scheduleId, slot, next.state, next.reason ?? null, next.txHash ?? null, next.received?.toString() ?? null]);
}

/** Base atoms bought or possibly bought. A pending or unknown order keeps its share of the budget. */
export async function committed(db: Queryable, scheduleId: string): Promise<bigint> {
  const { rows } = await db.query<{ total: string }>(
    "SELECT COALESCE(SUM(amount), 0)::text AS total FROM dca_slots WHERE schedule_id = $1 AND state IN ('CLAIMED','FILLED')", [scheduleId]);
  return BigInt(rows[0]!.total);
}
