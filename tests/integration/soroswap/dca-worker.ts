/**
 * A DCA worker in its own process so a test can lose it at an exact point.
 * argv: temporal address, task queue, database url, mode (live|fixture), crash point (after_send|after_submit|none).
 */
import { createPool } from "../../../packages/ledger/src/index.ts";
import { createDcaActivities } from "../../../packages/dca/src/activities.ts";
import { createDcaWorker } from "../../../packages/dca/src/temporal.ts";
import type { DcaPorts } from "../../../packages/dca/src/runner.ts";

const [address, taskQueue, databaseUrl, mode, crashAt] = process.argv.slice(2) as [string, string, string, string, string];
const pool = createPool(databaseUrl);
const die = (point: string) => {
  if (point !== crashAt) return;
  process.stdout.write(`crash ${point}\n`);
  process.kill(process.pid, "SIGKILL");
};
const ports: DcaPorts = mode === "live"
  ? (await import("./live-ports.ts")).livePorts(pool, die)
  : (await import("./fixture-ports.ts")).fixturePorts(pool, die);
const activities = createDcaActivities({ pool, ports, now: () => Math.floor(Date.now() / 1000), checkpoint: die });
const { worker } = await createDcaWorker({ address, taskQueue, activities });
process.stdout.write("ready\n");
await worker.run();
