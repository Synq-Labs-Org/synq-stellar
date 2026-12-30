/** One kernel-allowed supply, queued in the outbox the way a producer queues it. */
import type { Pool } from "../../../packages/ledger/src/index.ts";
import { enqueue } from "../../../workers/execution/src/outbox.ts";
import { GROUP_UUID, planOn, storeSnapshot, type Group } from "./lib.ts";

export async function queueSupply(pool: Pool, g: Group, amount: bigint) {
  const { plan, decision, inputs, snapshot } = await planOn(g, amount);
  if (decision.verdict !== "ALLOW") throw new Error(`kernel denied ${decision.reasons.join(",")}`);
  await storeSnapshot(pool, snapshot);
  return { plan, ...(await enqueue(pool, { groupId: GROUP_UUID, plan, decision, inputs })) };
}
