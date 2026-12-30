/** Devices, choices and the alerts themselves. Every read and write is for one member's own rows. */
import type { Queryable } from "@sync-stellar/ledger";
import { isEvent, DEFAULT_PREFERENCES, type AlertEvent, type Preferences } from "./events.ts";

/** A member's session lasts hours; a device keeps its alerts until it is signed out, or this long after it lapses. */
export const LAPSED_DAYS = 30;
export const DEVICE_LIMIT = 10;
/** The condition on `s` (sessions) under which a device may still be told. */
export const LIVE_SESSION = `s.revoked_at IS NULL AND s.expires_at > now() - interval '${LAPSED_DAYS} days'`;

export interface Device { readonly endpoint: string; readonly p256dh: string; readonly auth: string }

/** `session` is the hash the session is stored under. An address already known moves to whoever asks with it now. */
export async function subscribe(db: Queryable, userId: string, session: string, device: Device): Promise<void> {
  await db.query(
    `INSERT INTO push_subscriptions (session, user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE SET session = excluded.session, user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
       created_at = CASE WHEN push_subscriptions.user_id = excluded.user_id THEN push_subscriptions.created_at ELSE now() END`,
    [session, userId, device.endpoint, device.p256dh, device.auth]);
  // The newest devices stay: an old phone never stands in the way of a new one.
  await db.query(
    `DELETE FROM push_subscriptions WHERE id IN (SELECT id FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at DESC, id OFFSET ${DEVICE_LIMIT})`, [userId]);
}

export async function unsubscribe(db: Queryable, userId: string, endpoint: string): Promise<void> {
  await db.query("DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2", [userId, endpoint]);
}

/** The device this session subscribed, if any. */
export async function deviceOf(db: Queryable, userId: string, session: string): Promise<{ id: string; endpoint: string } | null> {
  const { rows } = await db.query<{ id: string; endpoint: string }>(
    "SELECT id, endpoint FROM push_subscriptions WHERE user_id = $1 AND session = $2 ORDER BY created_at DESC LIMIT 1", [userId, session]);
  return rows[0] ?? null;
}

export async function preferencesOf(db: Queryable, userId: string): Promise<Preferences> {
  const { rows } = await db.query<Preferences>("SELECT money, votes, goals, messages FROM alert_preferences WHERE user_id = $1", [userId]);
  return rows[0] ?? DEFAULT_PREFERENCES;
}

export async function savePreferences(db: Queryable, userId: string, p: Preferences): Promise<void> {
  await db.query(
    `INSERT INTO alert_preferences (user_id, money, votes, goals, messages) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id) DO UPDATE SET money = excluded.money, votes = excluded.votes, goals = excluded.goals, messages = excluded.messages`,
    [userId, p.money, p.votes, p.goals, p.messages]);
}

export interface Raise {
  readonly userId: string;
  readonly event: AlertEvent;
  /** The same key for the same happening, so that it is told once. */
  readonly key: string;
  readonly actorId?: string | null;
  readonly groupId?: string | null;
  /** A name the member gave something, such as a goal. Never an amount or a message. */
  readonly label?: string | null;
  /** Anything private: the alert then says only to open Sync, whoever and wherever it concerns. */
  readonly private?: boolean;
}

/**
 * The way every notice is raised, this package's own and other features'. A member with no device gets no row. It only
 * queues: call it after the change it speaks of has been committed, and let a failure here fail nothing else.
 */
export async function raiseAlert(db: Queryable, alert: Raise): Promise<void> {
  if (!isEvent(alert.event)) throw new TypeError(`unknown alert event: ${String(alert.event)}`);
  const hidden = alert.private === true;
  await db.query(
    `INSERT INTO alerts (user_id, event, dedupe, actor_id, group_id, label)
     SELECT $1, $2, $3, $4, $5, $6 WHERE EXISTS (SELECT 1 FROM push_subscriptions WHERE user_id = $1)
     ON CONFLICT (user_id, dedupe) DO NOTHING`,
    [alert.userId, hidden ? "private" : alert.event, alert.key.slice(0, 200), hidden ? null : alert.actorId ?? null, hidden ? null : alert.groupId ?? null,
      hidden ? null : alert.label?.slice(0, 80) ?? null]);
}

/** A test to one device, at most one a minute. */
export async function raiseTest(db: Queryable, userId: string, device: string): Promise<void> {
  await db.query(
    `INSERT INTO alerts (user_id, event, dedupe, subscription) VALUES ($1, 'test', 'test:' || $2::text || ':' || floor(extract(epoch FROM now()) / 60), $2::uuid)
     ON CONFLICT (user_id, dedupe) DO NOTHING`, [userId, device]);
}
