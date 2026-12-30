/** A throwaway database per test file on the local Postgres. */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { createPool, migrate, type Pool } from "../src/index.ts";
import { testDatabaseUrl } from "./url.ts";

const ADMIN_URL = testDatabaseUrl();

export async function temporaryDatabase(): Promise<{ pool: Pool; url: string; drop(): Promise<void> }> {
  const name = `sync_test_${randomBytes(6).toString("hex")}`;
  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: ADMIN_URL });
    await client.connect();
    try { await client.query(sql); } finally { await client.end(); }
  };
  await admin(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const pool = createPool(url.href);
  await migrate(pool);
  return {
    pool, url: url.href,
    async drop() {
      await pool.end();
      await admin(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}
