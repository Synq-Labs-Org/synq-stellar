/** The upkeep job as one chore of a long-running worker. Off unless the environment turns it on. */
import { upkeepHealth } from "./health.ts";
import { createUpkeepRunner, upkeepTransport, type RunnerOptions } from "./upkeep.ts";
import { configFromEnv } from "./upkeep-config.ts";
import { createPostgresUpkeepStore, type UpkeepDb } from "./upkeep-store.ts";

const CHECK_MS = 60_000;
const REPORT_MS = 3_600_000;

/**
 * Returns a function to call as often as convenient. It never waits for a run, so other chores are not held up, never
 * throws, and says `STORAGE UPKEEP ALARM` once an hour while anything is wrong.
 */
export function upkeepChore(db: UpkeepDb, options: RunnerOptions = {}): () => void {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(line));
  const now = options.now ?? (() => new Date());
  const alarm = (text: string) => log(`STORAGE UPKEEP ALARM: ${text}`);
  const runner = createUpkeepRunner(db, { transport: upkeepTransport, ...options, log: (line) => log(`storage upkeep: ${line}`) });
  const store = options.store ?? createPostgresUpkeepStore(db);
  let running = false;
  let checked = -Infinity;
  let reported = -Infinity;
  let closeMs: number | undefined;

  const work = async (): Promise<void> => {
    const result = await runner.step();
    if (result.status === "OFF") return;
    closeMs = result.ledgerMs ?? closeMs;
    if (result.alarms.length) alarm(`${result.alarms.join(", ")}${result.detail ? ` (${result.detail})` : ""}`);
    if (now().getTime() - reported < REPORT_MS) return;
    reported = now().getTime();
    const config = { ...configFromEnv(env), ...options.overrides };
    for (const problem of upkeepHealth(await store.health(), config, now(), closeMs).problems) alarm(problem);
  };
  return () => {
    if (running || now().getTime() - checked < CHECK_MS) return;
    checked = now().getTime();
    running = true;
    work().catch((error: unknown) => alarm(error instanceof Error ? error.message.slice(0, 200) : "unknown error"))
      .finally(() => { running = false; });
  };
}
