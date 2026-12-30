/** Another branch holds migration 0043. A database that already has it must still take 0042, and keep both. */
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../../packages/ledger/src/index.ts";
import { copyOf, template } from "./watch-world.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
const migrations = fileURLToPath(new URL("../../../infra/migrations", import.meta.url));

let tpl: Awaited<ReturnType<typeof template>>;
let directory: string;
beforeAll(async () => {
  tpl = await template();
  directory = mkdtempSync(join(tmpdir(), "sync-watch-migrations-"));
});
afterAll(async () => {
  rmSync(directory, { recursive: true, force: true });
  await tpl.drop();
});

describe("the watch's migration", () => {
  it("is applied where a later number already was", async () => {
    const db = await copyOf(tpl.name);
    try {
      // Back to a database that has everything but 0042, and a 0043.
      await db.pool.query("DROP TRIGGER plans_watch_refusal ON plans; DROP FUNCTION watch_count_refusal()");
      await db.pool.query("DROP TABLE watch_switches, watch_episodes, watch_pending, watch_groups, watch_chain, watch_refusals");
      await db.pool.query("DELETE FROM schema_migrations WHERE name = '0042_watch.sql'");
      for (const file of readdirSync(migrations)) if (file !== "0042_watch.sql") cpSync(join(migrations, file), join(directory, file));
      writeFileSync(join(directory, "0043_later.sql"), "CREATE TABLE something_later (id int);\n");
      expect(await migrate(db.pool, directory)).toEqual(["0043_later.sql"]);
      cpSync(join(migrations, "0042_watch.sql"), join(directory, "0042_watch.sql"));
      expect(await migrate(db.pool, directory)).toEqual(["0042_watch.sql"]);
      expect(await migrate(db.pool, directory)).toEqual([]);
      expect((await db.pool.query("SELECT count(*)::int AS n FROM watch_switches WHERE is_on")).rows[0]).toEqual({ n: 0 });
    } finally {
      await db.drop();
    }
  });
});
