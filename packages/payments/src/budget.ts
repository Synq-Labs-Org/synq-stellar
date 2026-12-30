/**
 * What the sponsor may spend on payments, held before anyone signs and settled with what the ledger charged. Daily
 * limits per person, per route and in total use the sponsor quota rows under names starting "payment", and the total
 * that was ever granted is the `payments` entries of the budget ledger. Exits and safety calls have pools of their own,
 * which nothing here names.
 */
import { Refusal } from "@sync-stellar/domain";
import { reserveQuota, settleQuota, type HeldReservation, type Pool, type Queryable } from "@sync-stellar/ledger";
import type pg from "pg";

export const PAYMENT_BUDGET = "payments";

export interface DailyLimit { readonly maxStroops: bigint; readonly maxOperations: number }
export interface Budgets { readonly perPerson: DailyLimit; readonly perRoute: DailyLimit; readonly perDay: DailyLimit }

const entry = (db: Queryable, networkId: string, kind: "CREDIT" | "RESERVE" | "SPEND" | "RELEASE", stroops: bigint, reference: string) =>
  db.query("INSERT INTO sponsor_budget_entries (budget, network_id, entry, stroops, reference) VALUES ($1,$2,$3,$4,$5)",
    [PAYMENT_BUDGET, networkId, kind, stroops.toString(), reference]);

/** Adds to what payments may spend. An operator's act, never a request's. */
export async function creditBudget(db: Queryable, networkId: string, stroops: bigint, reference: string): Promise<void> {
  await entry(db, networkId, "CREDIT", stroops, reference);
}

export async function availableBudget(db: Queryable, networkId: string): Promise<bigint> {
  const { rows } = await db.query<{ available: string }>(
    `SELECT COALESCE(sum(CASE WHEN entry IN ('CREDIT','RELEASE') THEN stroops ELSE -stroops END), 0)::text AS available
     FROM sponsor_budget_entries WHERE budget = $1 AND network_id = $2`, [PAYMENT_BUDGET, networkId]);
  return BigInt(rows[0]!.available);
}

const lock = (client: pg.PoolClient) => client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`sync-stellar:budget:${PAYMENT_BUDGET}`]);
const reserved = async (db: Queryable, reference: string, kind: "RESERVE" | "RELEASE"): Promise<bigint | null> => {
  const { rows } = await db.query<{ stroops: string }>(
    "SELECT stroops::text FROM sponsor_budget_entries WHERE budget = $1 AND reference = $2 AND entry = $3", [PAYMENT_BUDGET, reference, kind]);
  return rows[0] ? BigInt(rows[0].stroops) : null;
};

/**
 * Holds `stroops` of the grant for one thing paid outside a payment intent, or refuses: two asked at once cannot both
 * have the same money. Asked again for the same reference it holds nothing more. Must run inside a transaction.
 */
export async function holdFee(client: pg.PoolClient, networkId: string, reference: string, stroops: bigint): Promise<void> {
  await lock(client);
  if (await reserved(client, reference, "RESERVE") !== null) return;
  if (await availableBudget(client, networkId) < stroops) throw new Refusal("SPONSOR_BUDGET_EXHAUSTED");
  await entry(client, networkId, "RESERVE", stroops, reference);
}

/** Replaces that hold with what the ledger charged, once; nothing without a hold. Must run inside a transaction. */
export async function settleFee(client: pg.PoolClient, networkId: string, reference: string, actualStroops: bigint): Promise<void> {
  await lock(client);
  const held = await reserved(client, reference, "RESERVE");
  if (held === null || await reserved(client, reference, "RELEASE") !== null) return;
  await entry(client, networkId, "RELEASE", held, reference);
  await entry(client, networkId, "SPEND", actualStroops, reference);
}

/** Holds `stroops` for an intent in every limit, or in none. Must run inside a transaction. */
export async function reserve(client: pg.PoolClient, input: {
  intentId: string; userId: string; routeId: string; networkId: string; stroops: bigint; budgets: Budgets;
}): Promise<void> {
  const { budgets, stroops } = input;
  // The same order everywhere, so reservations cannot deadlock: the person, the route, the day, then the grant.
  const quota = await reserveQuota(client, {
    feeStroops: stroops,
    scopes: [
      { kind: "ACCOUNT", id: `payment:${input.userId}`, ...budgets.perPerson },
      { kind: "GLOBAL", id: `payment-route:${input.routeId}`, ...budgets.perRoute },
      { kind: "GLOBAL", id: "payment", ...budgets.perDay },
    ],
  });
  await lock(client);
  if (await availableBudget(client, input.networkId) < stroops) throw new Refusal("SPONSOR_BUDGET_EXHAUSTED");
  await entry(client, input.networkId, "RESERVE", stroops, input.intentId);
  await client.query("INSERT INTO payment_reservations (intent_id, budget, stroops, quota, state) VALUES ($1,$2,$3,$4,'HELD')",
    [input.intentId, PAYMENT_BUDGET, stroops.toString(), JSON.stringify(quota)]);
}

/**
 * Replaces what is held with what was charged; zero when the transaction was proven never to be included. Does nothing
 * without a held reservation, so it happens once. Must run in the transaction that ends the intent.
 */
export async function settle(client: pg.PoolClient, intentId: string, actualStroops: bigint, releaseOperation: boolean): Promise<void> {
  const { rows } = await client.query<{ stroops: string; quota: HeldReservation; network_id: string }>(
    `UPDATE payment_reservations r SET state = 'SETTLED', actual_stroops = $2, settled_at = now() FROM payment_intents i
     WHERE r.intent_id = $1 AND i.id = r.intent_id AND r.state = 'HELD' RETURNING r.stroops::text, r.quota, i.network_id`,
    [intentId, actualStroops.toString()]);
  const held = rows[0];
  if (!held) return;
  await settleQuota(client, held.quota, actualStroops, releaseOperation);
  await entry(client, held.network_id, "RELEASE", BigInt(held.stroops), intentId);
  await entry(client, held.network_id, "SPEND", actualStroops, intentId);
}

export async function readReservation(db: Pool, intentId: string): Promise<{ state: "HELD" | "SETTLED"; stroops: bigint; actualStroops: bigint | null } | null> {
  const { rows } = await db.query<{ state: "HELD" | "SETTLED"; stroops: string; actual_stroops: string | null }>(
    "SELECT state, stroops::text, actual_stroops::text FROM payment_reservations WHERE intent_id = $1", [intentId]);
  const r = rows[0];
  return r ? { state: r.state, stroops: BigInt(r.stroops), actualStroops: r.actual_stroops === null ? null : BigInt(r.actual_stroops) } : null;
}
