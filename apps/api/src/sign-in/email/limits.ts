/**
 * Database-backed rate limits for email sign-in, shared across every server process.
 * Subjects stored in `login_usage` are always SHA-256 or keyed hashes, never raw addresses or IPs.
 * Locks are taken in a fixed order (global -> ip -> address) so concurrent calls cannot deadlock.
 */
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { Refusal } from "@sync-stellar/domain";

export interface EmailLimits {
  readonly challengeTtlSeconds: number;
  readonly resendCooldownSeconds: number;
  readonly maxAttempts: number;
  readonly sendsPerAddressHour: number;
  readonly sendsPerAddressDay: number;
  readonly wrongCodesPerAddressHour: number;
  readonly startsPerIp5Min: number;
  /** Well under the service cap, so that one place cannot use up everybody's emails for the day. */
  readonly startsPerIpDay: number;
  readonly serviceSendsPerUtcDay: number;
  readonly serviceSendsPerUtcMonth: number;
}

export const DEFAULT_EMAIL_LIMITS: EmailLimits = {
  challengeTtlSeconds: 300,
  resendCooldownSeconds: 60,
  maxAttempts: 3,
  sendsPerAddressHour: 3,
  sendsPerAddressDay: 5,
  wrongCodesPerAddressHour: 10,
  startsPerIp5Min: 10,
  startsPerIpDay: 20,
  serviceSendsPerUtcDay: 80,
  serviceSendsPerUtcMonth: 2400,
};

export const BUCKETS = {
  startIp: "email_start_ip",
  send: "email_send",
  fail: "email_fail",
  serviceSend: "email_service_send",
} as const;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
export const GLOBAL_SUBJECT = sha256("global:email");
export const ipSubject = (ip: string): string => sha256(`email-ip:${ip}`);

const lock = (db: PoolClient, name: string) =>
  db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [name]);

export async function lockAddressLimit(db: PoolClient, lookup: string): Promise<void> {
  await lock(db, `email_limit:addr:${lookup}`);
}

/** For a resend, which is not counted against the caller's network address. */
export async function lockSendLimits(db: PoolClient, lookup: string): Promise<void> {
  await lock(db, "email_limit:global");
  await lockAddressLimit(db, lookup);
}

const countSince = async (db: PoolClient, bucket: string, subject: string, since: Date): Promise<number> => {
  const { rows } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM login_usage WHERE bucket = $1 AND subject = $2 AND at >= $3",
    [bucket, subject, since],
  );
  return rows[0]!.n;
};

const record = (db: PoolClient, bucket: string, subject: string, at: Date) =>
  db.query("INSERT INTO login_usage (bucket, subject, at) VALUES ($1, $2, $3)", [bucket, subject, at]);

const utcDayStart = (now: Date): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

const utcMonthStart = (now: Date): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

/**
 * Checks and reserves one send slot inside the caller's transaction, before any challenge or outbox row is written.
 * Checking the global cap first guarantees that hitting it refuses cleanly before spending quota.
 */
export async function reserveSend(
  db: PoolClient,
  args: { ipHash?: string; lookup: string; now: Date; limits: EmailLimits },
): Promise<void> {
  const { ipHash, lookup, now, limits } = args;
  // Fixed lock order: global -> ip -> address.
  await lock(db, "email_limit:global");
  if (ipHash !== undefined) await lock(db, `email_limit:ip:${ipHash}`);
  await lockAddressLimit(db, lookup);

  const dayUsed = await countSince(db, BUCKETS.serviceSend, GLOBAL_SUBJECT, utcDayStart(now));
  if (dayUsed >= limits.serviceSendsPerUtcDay) throw new Refusal("QUOTA_EXCEEDED");
  const monthUsed = await countSince(db, BUCKETS.serviceSend, GLOBAL_SUBJECT, utcMonthStart(now));
  if (monthUsed >= limits.serviceSendsPerUtcMonth) throw new Refusal("QUOTA_EXCEEDED");

  if (ipHash !== undefined) {
    const fiveMinAgo = new Date(now.getTime() - 5 * 60_000);
    if ((await countSince(db, BUCKETS.startIp, ipHash, fiveMinAgo)) >= limits.startsPerIp5Min) {
      throw new Refusal("RATE_LIMITED");
    }
    if ((await countSince(db, BUCKETS.startIp, ipHash, new Date(now.getTime() - 24 * 60 * 60_000))) >= limits.startsPerIpDay) {
      throw new Refusal("RATE_LIMITED");
    }
  }

  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  if ((await countSince(db, BUCKETS.send, lookup, hourAgo)) >= limits.sendsPerAddressHour) {
    throw new Refusal("RATE_LIMITED");
  }
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60_000);
  if ((await countSince(db, BUCKETS.send, lookup, dayAgo)) >= limits.sendsPerAddressDay) {
    throw new Refusal("RATE_LIMITED");
  }

  if (ipHash !== undefined) await record(db, BUCKETS.startIp, ipHash, now);
  await record(db, BUCKETS.send, lookup, now);
  await record(db, BUCKETS.serviceSend, GLOBAL_SUBJECT, now);
}

/** Counts wrong codes for an address across all challenges and generations in the rolling hour. */
export async function checkWrongCodeLimit(db: PoolClient, lookup: string, now: Date, limits: EmailLimits): Promise<boolean> {
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  return (await countSince(db, BUCKETS.fail, lookup, hourAgo)) < limits.wrongCodesPerAddressHour;
}

export async function recordWrongCode(db: PoolClient, lookup: string, now: Date): Promise<void> {
  await record(db, BUCKETS.fail, lookup, now);
}
