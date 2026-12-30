/** Test process: holds an advisory lock while the test cuts the database, then reports whether it is still alive. */
import { createPool, withAdvisoryLock } from "../../../packages/ledger/src/db.ts";

const pool = createPool(process.env.DATABASE_URL!);
pool.on("error", () => {});
await withAdvisoryLock(pool, "outage-test", async () => {
  process.stdout.write("locked\n");
  await new Promise((done) => setTimeout(done, 1500));
}).catch(() => {});
process.stdout.write("survived\n");
await pool.end();
