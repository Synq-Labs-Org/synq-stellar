import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Refusal } from "@sync-stellar/domain";
import { withAdvisoryLock, withTransaction, type Pool } from "./db.ts";

const DEFAULT_DIR = fileURLToPath(new URL("../../../infra/migrations/", import.meta.url));

/** Applies *.sql in name order, once each, under a lock. An edited, already-applied file is refused. */
export async function migrate(pool: Pool, directory: string = DEFAULT_DIR): Promise<string[]> {
  return withAdvisoryLock(pool, "sync-stellar:migrate", async () => {
    await pool.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    const { rows } = await pool.query<{ name: string; sha256: string }>("SELECT name, sha256 FROM schema_migrations");
    const applied = new Map(rows.map((r) => [r.name, r.sha256]));
    const done: string[] = [];
    for (const name of readdirSync(directory).filter((f) => f.endsWith(".sql")).sort()) {
      const sql = readFileSync(`${directory}/${name}`, "utf8");
      const sha256 = createHash("sha256").update(sql).digest("hex");
      const previous = applied.get(name);
      if (previous !== undefined) {
        if (previous !== sha256) throw new Refusal("MIGRATION_CHANGED", { name });
        continue;
      }
      await withTransaction(pool, async (client) => {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name, sha256) VALUES ($1, $2)", [name, sha256]);
      });
      done.push(name);
    }
    return done;
  });
}
