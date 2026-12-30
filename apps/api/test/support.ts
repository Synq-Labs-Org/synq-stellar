/** Test-only stand-ins. Sessions come from the real table; nothing here is shipped. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildServer, type ServerOptions } from "../src/server.ts";
import type { HealthPort, IdentityPort, SponsorPort } from "../src/ports.ts";
import { testDatabaseUrl } from "../../../packages/ledger/test/url.ts";

const ADMIN_URL = testDatabaseUrl();
export const ORIGIN = "http://localhost:5173";
export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export async function createDatabase() {
  const name = `sync_api_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 20 });
  pool.on("error", () => {});
  for (const file of ["0001_init.sql", "0002_api.sql", "0003_identity.sql", "0004_wiring.sql", "0006_redemptions.sql", "0014_recurring_buys.sql", "0015_passkey_proof.sql", "0016_people.sql", "0017_people_limits.sql", "0018_hold_count.sql", "0019_wallets.sql", "0020_payment_intents.sql", "0024_asset_groups.sql", "0029_sign_in_methods.sql", "0030_business_step_ups.sql", "0031_group_holds.sql", "0032_session_passkey.sql", "0033_worker_passes.sql", "0035_leave_and_erase.sql", "0044_account_closing.sql", "0047_exit_check.sql", "0048_private.sql", "0049_private_member.sql", "0050_private_address_calls.sql", "0051_private_deposit_time.sql"]) {
    await pool.query(readFileSync(new URL(`../../../infra/migrations/${file}`, import.meta.url), "utf8"));
  }
  return {
    pool,
    async drop() {
      await pool.end();
      // Closed sockets take a moment to leave the server. Forcing the drop would race them.
      for (let i = 0; i < 100; i++) {
        const open = await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name]);
        if (open.rowCount === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    },
  };
}

export function testIdentity(pool: pg.Pool): IdentityPort {
  const unused = async (): Promise<never> => { throw new Error("not used"); };
  return {
    challenge: unused,
    async verify() {
      const userId = await createUser(pool, "Verified");
      const { token, expiresAt } = await createSession(pool, userId);
      return { token, expiresAt, user: { id: userId, displayName: "Verified", username: null } };
    },
    async resolveSession(token) {
      const result = await pool.query<{ id: string; display_name: string; expires_at: Date }>(
        `SELECT u.id, u.display_name, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
        [sha256(token)],
      );
      const row = result.rows[0];
      return row ? { user: { id: row.id, displayName: row.display_name, username: null }, expiresAt: row.expires_at } : null;
    },
    async revokeSession(token) {
      await pool.query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1", [sha256(token)]);
    },
  };
}

export async function createUser(pool: pg.Pool, name: string, smartAccount: string | null = null): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO users (id, display_name, network_id, smart_account) VALUES ($1, $2, $3, $4)", [id, name, sha256("net"), smartAccount]);
  return id;
}

export async function createSession(pool: pg.Pool, userId: string, ttlMs = 3_600_000) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + ttlMs);
  await pool.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)", [sha256(token), userId, expiresAt]);
  return { token, expiresAt };
}

export interface Actor { id: string; token: string }
export async function createActor(pool: pg.Pool, name: string, smartAccount: string | null = null): Promise<Actor> {
  const id = await createUser(pool, name, smartAccount);
  return { id, token: (await createSession(pool, id)).token };
}

export const testSponsor: SponsorPort = {
  async prepare(_userId, request) {
    return { operationId: randomUUID(), networkId: sha256("net"), signingPayload: "dGVzdA", expiresAt: new Date(Date.now() + 60_000).toISOString(), ...request };
  },
  async submit() { throw new Error("not used"); },
  async activate() { throw new Error("not used"); },
  async consent() { throw new Error("not used"); },
  async acknowledge() { throw new Error("not used"); },
};

export const healthy: HealthPort = { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" };

const generous = { capacity: 1e6, refillPerSecond: 1e6 };
export async function testServer(pool: pg.Pool, overrides: Partial<ServerOptions> = {}): Promise<FastifyInstance> {
  return buildServer({
    publicOrigin: ORIGIN, pool, health: healthy, logger: false, rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
    ...overrides, ports: { identity: testIdentity(pool), ...overrides.ports },
  });
}

export const cookieOf = (actor: Actor): string => `sync_session=${actor.token}`;

export function call(
  app: FastifyInstance, actor: Actor | null, method: "GET" | "POST" | "DELETE", url: string,
  body?: unknown, headers: Record<string, string> = {},
) {
  const options: InjectOptions = {
    method, url,
    headers: {
      ...(actor ? { cookie: cookieOf(actor) } : {}),
      ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": randomUUID() }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { payload: typeof body === "string" ? body : JSON.stringify(body) }),
  };
  return app.inject(options);
}
