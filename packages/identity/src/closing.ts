/**
 * The sign-in half of closing an account: which passkeys are old enough to approve it, and ending every way in. Nothing
 * on the ledger is touched: a passkey's rule on the account stays where it is, and only our own records stop.
 */
import type { PoolClient } from "pg";
import { ADDRESS_USE, outboxUse, type EmailKeys } from "./email-address.ts";

/** A passkey younger than this cannot approve a closing: whoever just added one may not be the account's owner. */
export const NEW_PASSKEY_DAYS = 3;

/** Working passkeys made, and switched on, at least {@link NEW_PASSKEY_DAYS} ago. */
export async function passkeysThatMayClose(db: Pick<PoolClient, "query">, userId: string): Promise<string[]> {
  const { rows } = await db.query<{ credential_id: string }>(
    `SELECT c.credential_id FROM credentials c WHERE c.user_id = $1 AND c.revoked_at IS NULL
        AND greatest(c.created_at, (SELECT max(e.occurred_at) FROM credential_events e
              WHERE e.credential_id = c.credential_id AND e.user_id = c.user_id AND e.event IN ('ENROLLED', 'ACTIVATED')))
            <= now() - make_interval(days => $2)
      ORDER BY c.created_at`,
    [userId, NEW_PASSKEY_DAYS]);
  return rows.map((r) => r.credential_id);
}

/** The addresses of a member's confirmed email sign-ins, as kept. */
export async function sealedEmails(db: Pick<PoolClient, "query">, userId: string): Promise<string[]> {
  const { rows } = await db.query<{ sealed_email: string }>(
    "SELECT sealed_email FROM login_methods WHERE user_id = $1 AND kind = 'EMAIL' AND removed_at IS NULL", [userId]);
  return rows.map((r) => r.sealed_email);
}

/** Mail still waiting for an address that is being forgotten, and every code asked for it, are dropped. */
async function forgetMail(db: PoolClient, userId: string, keys: EmailKeys | null): Promise<void> {
  const lookups = (await db.query<{ lookup: string }>("SELECT lookup FROM login_methods WHERE user_id = $1 AND kind = 'EMAIL'", [userId])).rows.map((r) => r.lookup);
  const theirs = "user_id = $1 OR lookup = ANY($2::text[])";
  await db.query(`DELETE FROM email_outbox WHERE challenge_id IN (SELECT id FROM email_challenges WHERE ${theirs})`, [userId, lookups]);
  await db.query(`DELETE FROM email_challenges WHERE ${theirs}`, [userId, lookups]);

  const sealed = await sealedEmails(db, userId);
  await db.query("DELETE FROM email_outbox WHERE sealed = ANY($1::text[])", [sealed]);
  if (!keys) return;
  // Other notices keep the address inside their own sealed text.
  const open = (text: string, use: string): string | null => {
    try { return keys.open(text, use); } catch { return null; }
  };
  const addresses = new Set(sealed.map((s) => open(s, ADDRESS_USE)?.toLowerCase()).filter(Boolean));
  if (!addresses.size) return;
  const waiting = await db.query<{ id: string; sealed: string }>("SELECT id, sealed FROM email_outbox WHERE sealed IS NOT NULL");
  const gone = waiting.rows.filter((row) => {
    const content = open(row.sealed, outboxUse(row.id));
    return content !== null && addresses.has(String((JSON.parse(content) as { to?: string }).to).toLowerCase());
  }).map((row) => row.id);
  await db.query("DELETE FROM email_outbox WHERE id = ANY($1::uuid[])", [gone]);
}

/**
 * Ends every session, passkey record, sign-in method and outside wallet link, frees the person from their name,
 * username and photo, and marks the account closed. Call it in the closing transaction, with the member's row held.
 */
export async function endSignIn(db: PoolClient, userId: string, keys: EmailKeys | null): Promise<void> {
  await forgetMail(db, userId, keys);
  await db.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
  await db.query("UPDATE credentials SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
  await db.query(
    "INSERT INTO login_method_events (user_id, method_id, event, kind) SELECT user_id, id, 'REMOVED', kind FROM login_methods WHERE user_id = $1 AND removed_at IS NULL",
    [userId]);
  // The keyed hash goes too, so that nothing here still answers to the address, which may open a new account.
  await db.query(
    `UPDATE login_methods SET removed_at = COALESCE(removed_at, clock_timestamp()), sealed_email = NULL,
        lookup = encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex') WHERE user_id = $1`, [userId]);
  await db.query("DELETE FROM wallet_login_challenges WHERE user_id = $1", [userId]);
  await db.query("UPDATE wallet_challenges SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL", [userId]);
  await db.query("UPDATE challenges SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL", [userId]);
  await db.query("DELETE FROM step_ups WHERE user_id = $1", [userId]);
  await db.query(
    "UPDATE wallet_bindings SET status = 'REVOKED', revoked_at = now(), capabilities = '{}' WHERE user_id = $1 AND kind = 'CLASSIC_G' AND revoked_at IS NULL",
    [userId]);
  await db.query("INSERT INTO retired_usernames (username) SELECT username FROM users WHERE id = $1 AND username IS NOT NULL ON CONFLICT DO NOTHING", [userId]);
  await db.query("DELETE FROM user_photos WHERE user_id = $1", [userId]);
  // Every alert address and what was waiting to be sent to it.
  for (const table of ["alerts", "push_subscriptions", "alert_preferences", "wake_sends"]) await db.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
  await db.query(
    "UPDATE users SET username = NULL, display_name = 'Closed account', photo_version = photo_version + 1, closed_at = now() WHERE id = $1",
    [userId]);
}
