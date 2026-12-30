/** Opaque random session tokens; only their SHA-256 is stored. A session is never consent to a transaction. */
import { createHash, randomBytes } from "node:crypto";
import type { Pool, Queryable } from "@sync-stellar/ledger";

export type LoginMethod = "PASSKEY" | "EMAIL" | "WALLET";

export interface SessionView {
  readonly user: { readonly id: string; readonly displayName: string; readonly username: string | null };
  readonly expiresAt: Date;
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export function createSessions(pool: Pool, options: { ttlSeconds: number; now: () => number }) {
  const resolve = async (token: string, db: Queryable = pool): Promise<SessionView | null> => {
    const { rows } = await db.query<{ id: string; display_name: string; username: string | null; expires_at: Date }>(
      `SELECT u.id, u.display_name, u.username, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > $2`, [hashToken(token), new Date(options.now())]);
    const row = rows[0];
    return row ? { user: { id: row.id, displayName: row.display_name, username: row.username }, expiresAt: row.expires_at } : null;
  };
  return {
    /** Within `db` when given, so that a sign-in and what it used up take effect together. */
    async issue(userId: string, how: { method: LoginMethod; platform?: string | null; credentialId?: string } = { method: "PASSKEY" }, db: Queryable = pool): Promise<SessionView & { token: string }> {
      const token = randomBytes(32).toString("base64url");
      await db.query("INSERT INTO sessions (token_hash, user_id, expires_at, method, platform, credential_id) VALUES ($1, $2, $3, $4, $5, $6)",
        [hashToken(token), userId, new Date(options.now() + options.ttlSeconds * 1000), how.method, how.platform ?? null, how.credentialId ?? null]);
      return { ...(await resolve(token, db))!, token };
    },
    resolve: (token: string) => resolve(token),
    async revoke(token: string): Promise<void> {
      await pool.query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL", [hashToken(token)]);
    },
    async revokeAll(userId: string): Promise<void> {
      await pool.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
    },
  };
}
