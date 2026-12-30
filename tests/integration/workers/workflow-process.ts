/** A workflow worker in its own process, so the test can kill it outright. Reads status only; no funding, no key. */
import { createPool } from "../../../packages/ledger/src/index.ts";
import { createActivities } from "../../../workers/workflow/src/activities.ts";
import { createWorker } from "../../../workers/workflow/src/worker.ts";

const [address, taskQueue, databaseUrl] = process.argv.slice(2) as [string, string, string];
const pool = createPool(databaseUrl);
const activities = createActivities({ pool, funding: {} as never, now: () => 0 });
const { worker } = await createWorker({ address, taskQueue, activities });
process.stdout.write("ready\n");
await worker.run();
