/** A workflow worker in its own process, so everything it and the Temporal runtime print can be read. */
import { createFunding, createArcSource, type FundingPorts } from "../../../packages/funding/src/index.ts";
import { createPool } from "../../../packages/ledger/src/index.ts";
import { createActivities } from "../../../workers/workflow/src/activities.ts";
import { createWorker } from "../../../workers/workflow/src/worker.ts";

const [address, taskQueue, databaseUrl, arcUrl] = process.argv.slice(2) as [string, string, string, string];
const pool = createPool(databaseUrl);
const unused = async (): Promise<never> => { throw new Error("not used"); };
// Only the source chain is reached: the deposit stops at confirming its burn.
const ports = { source: createArcSource(arcUrl), stellar: {}, attestations: { poll: unused }, route: unused, receiverWasmHash: "", now: () => 1_000_000 } as unknown as FundingPorts;
const activities = createActivities({ pool, funding: createFunding(pool, ports), now: () => 1_000_000 });
const { worker, close } = await createWorker({ address, taskQueue, activities });
process.stdout.write("ready\n");
await worker.run();
await close();
await pool.end();
