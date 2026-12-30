/**
 * Finds what happened, and tells the devices. It only reads other features' tables, so no payment, vote, withdrawal or
 * sign-in can be slowed or refused by an alert. A happening is found for half an hour after it, and told once.
 */
import type { Pool } from "@sync-stellar/ledger";
import { CHOOSABLE, DEFAULT_PREFERENCES, EVENTS, isEvent, safeName } from "./events.ts";
import type { Send } from "./push.ts";
import { LIVE_SESSION } from "./store.ts";

export const ATTEMPTS = 5;
/** The most alerts one member is sent in an hour, however many ask or write. Security alerts are not counted. */
export const PER_HOUR = 20;
const FOR = "interval '30 minutes'";

/** A member is read about only if a device of theirs is waiting, and only for what happened after it asked. */
const told = (user: string, at: string) =>
  `EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = ${user} AND p.created_at <= ${at}) AND ${at} > now() - ${FOR}`;

const ADD = "INSERT INTO alerts (user_id, event, dedupe, actor_id, group_id)";
const ONCE = "ON CONFLICT (user_id, dedupe) DO NOTHING";

/** Each reads one kind of happening. One that fails, for a table this server does not have, stops none of the others. */
export const SOURCES: Readonly<Record<string, string>> = {
  received: `${ADD} SELECT r.recipient, 'money_received', 'received:' || r.id, r.payer, NULL::uuid FROM transfer_receipts r
    WHERE r.recipient IS NOT NULL AND r.recipient <> r.payer AND ${told("r.recipient", "r.confirmed_at")} ${ONCE}`,
  asked: `${ADD} SELECT n.user_id, 'payment_asked', 'asked:' || n.request_id, q.requester, NULL::uuid FROM payment_notices n
    JOIN payment_requests q ON q.id = n.request_id WHERE n.kind = 'RECEIVED' AND ${told("n.user_id", "n.created_at")} ${ONCE}`,
  proposed: `${ADD} SELECT m.user_id, 'approval_needed', 'vote:' || e.group_id || ':' || to_char(e.occurred_at, 'YYYYMMDDHH24'), NULL::uuid, e.group_id
    FROM chat_events e JOIN memberships m ON m.group_id = e.group_id AND m.status = 'ACTIVE' AND m.user_id::text <> e.actor
    WHERE e.kind = 'MANDATE_PROPOSED' AND ${told("m.user_id", "e.occurred_at")} ${ONCE}`,
  watched: `${ADD} SELECT m.user_id, CASE w.kind WHEN 'ENDING' THEN 'rules_ending' ELSE 'approval_needed' END,
      CASE w.kind WHEN 'ENDING' THEN 'ending:' || w.id ELSE 'vote:' || w.group_id || ':' || to_char(w.opened_at, 'YYYYMMDDHH24') END, NULL::uuid, w.group_id
    FROM watch_episodes w JOIN memberships m ON m.group_id = w.group_id AND m.status = 'ACTIVE'
    WHERE w.kind IN ('ENDING', 'PROPOSAL_WAITING') AND w.closed_at IS NULL AND ${told("m.user_id", "w.opened_at")} ${ONCE}`,
  paidOut: `${ADD} SELECT w.user_id, 'withdrawal_ready', 'withdrawal:' || w.vault || ':' || w.request_id, NULL::uuid, w.group_id
    FROM asset_withdrawals w WHERE w.state = 'PAID' AND ${told("w.user_id", "w.updated_at")} ${ONCE}`,
  redeemed: `${ADD} SELECT u.id, 'withdrawal_ready', 'redemption:' || r.vault || ':' || r.request_id, NULL::uuid, r.group_id
    FROM redemption_requests r JOIN users u ON u.smart_account = r.member WHERE r.state = 'PAID' AND ${told("u.id", "r.updated_at")} ${ONCE}`,
  signedIn: `${ADD} SELECT s.user_id, 'new_sign_in', 'session:' || s.id, NULL::uuid, NULL::uuid FROM sessions s
    WHERE ${told("s.user_id", "s.created_at")} AND NOT EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.session = s.token_hash) ${ONCE}`,
  passkeys: `${ADD} SELECT c.user_id, CASE c.event WHEN 'ENROLLED' THEN 'passkey_added' ELSE 'passkey_removed' END,
      'passkey:' || CASE c.event WHEN 'ENROLLED' THEN 'added:' ELSE 'removed:' END || c.credential_id, NULL::uuid, NULL::uuid
    FROM credential_events c WHERE c.event IN ('ENROLLED', 'DEACTIVATED', 'REMOVED') AND ${told("c.user_id", "c.occurred_at")} ${ONCE}`,
  direct: `${ADD} SELECT e.user_id, 'message', 'chat:' || e.chat_id || ':' || floor(extract(epoch FROM e.occurred_at) / 600), d.sender, NULL::uuid
    FROM member_events e JOIN direct_messages d ON d.chat_id = e.chat_id AND d.seq = e.message_seq
    WHERE e.kind = 'MESSAGE' AND d.sender <> e.user_id AND ${told("e.user_id", "e.occurred_at")} ${ONCE}`,
};

export interface WorkerOptions {
  readonly pool: Pool;
  readonly send: Send;
  readonly log?: (line: string) => void;
  readonly intervalMs?: number;
}

export function createAlertsWorker({ pool, send, log = () => {}, intervalMs = 10_000 }: WorkerOptions) {
  const broken = new Set<string>();

  async function gather(): Promise<void> {
    for (const [name, sql] of Object.entries(SOURCES)) {
      try {
        await pool.query(sql);
        broken.delete(name);
      } catch (error) {
        if (!broken.has(name)) log(`alerts: ${name} could not be read (${(error as { code?: string }).code ?? "error"})`);
        broken.add(name);
      }
    }
  }

  /** Signed-out devices go, and so does everything older than a day: nothing here is a history of anyone. */
  async function sweep(): Promise<void> {
    await pool.query(`DELETE FROM push_subscriptions p USING sessions s WHERE s.token_hash = p.session AND NOT (${LIVE_SESSION})`);
    await pool.query("DELETE FROM alerts WHERE created_at < now() - interval '1 day'");
  }

  /** One delivery for each device that wants the alert's kind. */
  async function expand(): Promise<void> {
    const choices = CHOOSABLE.map((c) => `WHEN '${c}' THEN coalesce(f.${c}, ${DEFAULT_PREFERENCES[c]})`).join(" ");
    const categories = Object.entries(EVENTS).map(([event, def]) => `('${event}', '${def.category}')`).join(", ");
    await pool.query(
      `WITH waiting AS (SELECT id, user_id, event, subscription, created_at FROM alerts WHERE expanded_at IS NULL ORDER BY created_at LIMIT 500 FOR UPDATE SKIP LOCKED),
       kinds (event, category) AS (VALUES ${categories}),
       ranked AS (
         SELECT a.*, k.category, CASE WHEN k.category = 'security' THEN false ELSE
             row_number() OVER (PARTITION BY a.user_id, k.category = 'security' ORDER BY a.created_at, a.id)
             + (SELECT count(*) FROM alerts b WHERE b.user_id = a.user_id AND b.counted AND b.expanded_at > now() - interval '1 hour') > ${PER_HOUR}
           END AS over
           FROM waiting a JOIN kinds k ON k.event = a.event),
       queued AS (
         INSERT INTO alert_deliveries (alert_id, subscription)
         SELECT a.id, p.id FROM ranked a
           JOIN push_subscriptions p ON p.user_id = a.user_id AND (a.subscription IS NULL OR p.id = a.subscription)
           JOIN sessions s ON s.token_hash = p.session AND ${LIVE_SESSION}
           LEFT JOIN alert_preferences f ON f.user_id = a.user_id
          WHERE NOT a.over AND CASE a.category ${choices} ELSE true END
         ON CONFLICT DO NOTHING
         RETURNING alert_id)
       UPDATE alerts SET expanded_at = now(),
              counted = id IN (SELECT q.alert_id FROM queued q JOIN ranked r ON r.id = q.alert_id WHERE r.category <> 'security')
        WHERE id IN (SELECT id FROM waiting)`);
  }

  interface Due {
    alert_id: string; subscription: string; attempts: number; endpoint: string; p256dh: string; auth: string;
    event: string; group_id: string | null; who: string | null; place: string | null; label: string | null; private: boolean;
  }

  async function deliver(): Promise<number> {
    // Taken with a lease: a copy of this server, or this one after a crash, asks again only once the lease has run out.
    const { rows } = await pool.query<Due>(
      `WITH due AS (
         SELECT d.alert_id, d.subscription FROM alert_deliveries d
           JOIN push_subscriptions p ON p.id = d.subscription JOIN sessions s ON s.token_hash = p.session AND ${LIVE_SESSION}
          WHERE d.next_at <= now() ORDER BY d.next_at LIMIT 50 FOR UPDATE OF d SKIP LOCKED),
       leased AS (
         UPDATE alert_deliveries d SET attempts = d.attempts + 1, next_at = now() + make_interval(secs => 30 * power(4, d.attempts))
           FROM due WHERE d.alert_id = due.alert_id AND d.subscription = due.subscription
         RETURNING d.alert_id, d.subscription, d.attempts)
       SELECT l.alert_id, l.subscription, l.attempts, p.endpoint, p.p256dh, p.auth, a.event, a.group_id, a.label,
              u.display_name AS who, g.name AS place
         FROM leased l JOIN alerts a ON a.id = l.alert_id JOIN push_subscriptions p ON p.id = l.subscription
         LEFT JOIN users u ON u.id = a.actor_id LEFT JOIN groups g ON g.id = a.group_id`);
    await Promise.all(rows.map(async (row) => {
      if (!isEvent(row.event)) return void await done(row);
      const words = EVENTS[row.event].words({ who: safeName(row.who), place: safeName(row.label ?? row.place) }, row.group_id);
      const result = await send(row, JSON.stringify({ v: 1, ...words, tag: row.alert_id }), EVENTS[row.event].category === "security");
      if (result === "GONE") return void await pool.query("DELETE FROM push_subscriptions WHERE id = $1", [row.subscription]);
      if (result === "RETRY" && row.attempts < ATTEMPTS) return;
      if (result !== "SENT") log(`alerts: an alert was not delivered (${result})`);
      await done(row);
    }));
    return rows.length;
  }

  const done = (row: { alert_id: string; subscription: string }) =>
    pool.query("DELETE FROM alert_deliveries WHERE alert_id = $1 AND subscription = $2", [row.alert_id, row.subscription]);

  async function tick(): Promise<void> {
    await sweep();
    await gather();
    await expand();
    await deliver();
  }

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  return {
    tick,
    start(): void {
      timer ??= setInterval(() => {
        running ??= tick().catch((error: unknown) => log(`alerts: ${(error as { code?: string }).code ?? "failed"}`)).finally(() => { running = undefined; });
      }, intervalMs);
    },
    async stop(): Promise<void> {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}
