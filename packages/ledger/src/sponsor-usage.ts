import type { QuotaScope, Reservation } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type pg from "pg";
import type { Queryable } from "./db.ts";

/** What an execution row remembers about its reservation, under `expected.sponsor`. */
export interface HeldReservation {
  day: string;
  feeStroops: string;
  scopes: { kind: QuotaScope["kind"]; id: string }[];
  settled: boolean;
}

const RANK: Record<QuotaScope["kind"], number> = { SESSION: 0, ACCOUNT: 1, GLOBAL: 2 };
/** One lock order for every transaction, so concurrent reservations cannot deadlock. */
const ordered = <T extends { kind: QuotaScope["kind"] }>(scopes: readonly T[]) => [...scopes].sort((a, b) => RANK[a.kind] - RANK[b.kind]);

/**
 * Refuses a reservation that would take its account under the floor it names. Fees of every unfinished execution of that
 * account count as spent, and the lock makes two reservations see each other. Must run inside a transaction.
 */
async function holdFloor(client: pg.PoolClient, executionId: string, { floor, feeStroops }: Reservation): Promise<void> {
  if (!floor) return;
  if (floor.balanceStroops === null) throw new Refusal("SPONSOR_BALANCE_UNKNOWN");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`sync-stellar:floor:${floor.source}`]);
  // A reservation left open longer than a day is of a transaction that can no longer be included.
  const { rows } = await client.query<{ held: string }>(
    `SELECT COALESCE(sum((expected->'sponsor'->>'feeStroops')::numeric), 0)::text AS held FROM executions
      WHERE id <> $1 AND expected->>'source' = $2 AND expected->'sponsor'->>'settled' = 'false' AND updated_at > now() - interval '1 day'`,
    [executionId, floor.source]);
  if (floor.balanceStroops - BigInt(rows[0]!.held) - feeStroops < floor.minimumStroops) throw new Refusal("SPONSOR_BALANCE_LOW");
}

const NO_ROOM = ["SPONSOR_QUOTA_EXCEEDED", "SPONSOR_BALANCE_LOW", "SPONSOR_BALANCE_UNKNOWN"];

/** The floor and the quota together. Must run inside a transaction. */
export async function reserve(client: pg.PoolClient, executionId: string, reservation: Reservation): Promise<HeldReservation> {
  const { floor, overflow, feeStroops, scopes } = reservation;
  if (!floor?.primaryOnly || !overflow) {
    await holdFloor(client, executionId, reservation);
    return reserveQuota(client, reservation);
  }
  await client.query("SAVEPOINT floor");
  try {
    await holdFloor(client, executionId, reservation);
    return await reserveScopes(client, { feeStroops, scopes });
  } catch (error) {
    if (!(error instanceof Refusal && NO_ROOM.includes(error.code))) throw error;
    await client.query("ROLLBACK TO SAVEPOINT floor");
    return reserveScopes(client, { feeStroops, scopes: overflow });
  }
}

/**
 * Reserves one operation and `feeStroops` in every scope, or nothing; then the same in every overflow scope, if any.
 * Must run inside a transaction.
 */
export async function reserveQuota(client: pg.PoolClient, reservation: Reservation): Promise<HeldReservation> {
  const { overflow, ...primary } = reservation;
  if (!overflow) return reserveScopes(client, primary);
  await client.query("SAVEPOINT quota");
  try {
    return await reserveScopes(client, primary);
  } catch (error) {
    if (!(error instanceof Refusal && error.code === "SPONSOR_QUOTA_EXCEEDED")) throw error;
    await client.query("ROLLBACK TO SAVEPOINT quota");
    return reserveScopes(client, { feeStroops: reservation.feeStroops, scopes: overflow });
  }
}

async function reserveScopes(client: pg.PoolClient, reservation: Reservation): Promise<HeldReservation> {
  const { rows } = await client.query<{ day: string }>("SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day");
  const day = rows[0]!.day;
  const fee = reservation.feeStroops.toString();
  for (const scope of ordered(reservation.scopes)) {
    await client.query("INSERT INTO sponsor_usage (scope_kind, scope_id, day, fee_stroops, operations) VALUES ($1, $2, $3, 0, 0) ON CONFLICT (scope_kind, scope_id, day) DO NOTHING",
      [scope.kind, scope.id, day]);
    const updated = await client.query(
      `UPDATE sponsor_usage SET fee_stroops = fee_stroops + $4::numeric, operations = operations + 1
       WHERE scope_kind = $1 AND scope_id = $2 AND day = $3 AND fee_stroops + $4::numeric <= $5::numeric AND operations + 1 <= $6`,
      [scope.kind, scope.id, day, fee, scope.maxStroops.toString(), scope.maxOperations]);
    if (updated.rowCount !== 1) throw new Refusal("SPONSOR_QUOTA_EXCEEDED", { scope: scope.kind });
  }
  return { day, feeStroops: fee, scopes: reservation.scopes.map(({ kind, id }) => ({ kind, id })), settled: false };
}

/** Replaces the reserved maximum with what was actually charged. The caller guarantees this runs once. */
export async function settleQuota(client: pg.PoolClient, held: HeldReservation, actualStroops: bigint, releaseOperation: boolean): Promise<void> {
  for (const scope of ordered(held.scopes)) {
    await client.query(
      "UPDATE sponsor_usage SET fee_stroops = fee_stroops - $4::numeric + $5::numeric, operations = operations - $6 WHERE scope_kind = $1 AND scope_id = $2 AND day = $3",
      [scope.kind, scope.id, held.day, held.feeStroops, actualStroops.toString(), releaseOperation ? 1 : 0]);
  }
}

export async function readUsage(db: Queryable, kind: QuotaScope["kind"], id: string, day?: string): Promise<{ feeStroops: bigint; operations: number }> {
  const { rows } = await db.query<{ fee_stroops: string; operations: number }>(
    "SELECT fee_stroops, operations FROM sponsor_usage WHERE scope_kind = $1 AND scope_id = $2 AND day = COALESCE($3::date, (now() AT TIME ZONE 'UTC')::date)",
    [kind, id, day ?? null]);
  return { feeStroops: BigInt(rows[0]?.fee_stroops ?? "0"), operations: rows[0]?.operations ?? 0 };
}
