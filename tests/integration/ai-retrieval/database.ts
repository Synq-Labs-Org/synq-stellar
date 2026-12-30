/** A throwaway database with every migration applied, and a second pool that may only do what `sync_ai` may. */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createPool, type Pool } from "../../../packages/ledger/src/index.ts";
import { testDatabaseUrl } from "../../../packages/ledger/test/url.ts";

const ADMIN_URL = testDatabaseUrl();
const MIGRATIONS = new URL("../../../infra/migrations/", import.meta.url);

export interface TestDatabase { readonly name: string; readonly url: URL; readonly pool: Pool; readonly ai: Pool; drop(): Promise<void> }

export async function createDatabase(): Promise<TestDatabase> {
  const name = `sync_ai_${randomBytes(6).toString("hex")}`;
  const admin = createPool(ADMIN_URL);
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const pool = createPool(url.href);
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    await pool.query(readFileSync(new URL(file, MIGRATIONS), "utf8"));
  }
  const asReader = new URL(url);
  asReader.searchParams.set("options", "-c role=sync_ai");
  const ai = createPool(asReader.href);
  return {
    name, url, pool, ai,
    async drop() {
      await ai.end();
      await pool.end();
      // Closed sockets take a moment to leave the server, and forcing the drop would race them.
      while ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name])).rowCount) await new Promise((done) => setTimeout(done, 20));
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    },
  };
}
