// Applies infra/migrations to DATABASE_URL, retrying while a freshly started Postgres settles.
import { createPool, migrate } from "../../packages/ledger/src/index.ts";
import { migrateSupervisor } from "../../packages/supervisor/src/postgres/index.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

for (let attempt = 1; ; attempt += 1) {
  const pool = createPool(url);
  try {
    const applied = [...(await migrate(pool)), ...(await migrateSupervisor(pool))];
    console.log(applied.length ? `migrations applied: ${applied.join(", ")}` : "migrations already applied");
    await pool.end();
    break;
  } catch (error) {
    await pool.end().catch(() => {});
    // Only connection trouble is worth another try; a bad migration is not.
    if (attempt >= 20 || !/ECONNREFUSED|ECONNRESET|terminated|starting up/i.test(String(error?.message ?? error))) throw error;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
