/** A throwaway database of our own on the shared Postgres, with every migration in the repository applied. */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createPool } from "../../../packages/conversation/src/index.ts";
import { testDatabaseUrl } from "../../../packages/ledger/test/url.ts";

const ADMIN_URL = testDatabaseUrl();
const MIGRATIONS = new URL("../../../infra/migrations/", import.meta.url);

export async function createDatabase() {
  const name = `sync_isolation_${randomBytes(6).toString("hex")}`;
  const admin = createPool(ADMIN_URL, 1);
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString(), 20);
  for (const directory of [MIGRATIONS, new URL("../../../packages/supervisor/migrations/", import.meta.url)]) {
    for (const file of readdirSync(directory).filter((f) => f.endsWith(".sql")).sort()) {
      await pool.query(readFileSync(new URL(file, directory), "utf8"));
    }
  }
  return {
    name, pool,
    async drop() {
      await pool.end();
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

/** The HTTP client can leave a socket open that has sent no request, which would hold `close` until it times out. */
export async function closeServer(app: { server: { closeAllConnections(): void }; close(): PromiseLike<unknown> }): Promise<void> {
  app.server.closeAllConnections();
  await app.close();
}
