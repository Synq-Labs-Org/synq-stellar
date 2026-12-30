/**
 * The collector's database connections. Each one switches to `sync_watcher` as it opens, so that whatever login the
 * address names, every statement runs with that role's rights: the market tables and nothing else.
 */
import pg from "pg";

export async function connectAsWatcher(connectionString: string, log: (line: string) => void): Promise<pg.Pool> {
  const pool = new pg.Pool({ connectionString, max: 4, options: "-c role=sync_watcher" });
  // A dropped idle connection is replaced on the next use; without a listener it would end the process.
  pool.on("error", () => log("a database connection dropped"));
  pool.on("connect", (client) => client.on("error", () => log("a database connection dropped")));
  const who = await pool.query<{ u: string }>("SELECT current_user AS u").catch(async (error: unknown) => {
    await pool.end();
    throw error;
  });
  if (who.rows[0]?.u !== "sync_watcher") {
    await pool.end();
    throw new Error("WATCHER_ROLE_REQUIRED");
  }
  return pool;
}
