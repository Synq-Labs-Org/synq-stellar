/**
 * What only an operator may do with Sync's AI, from a shell on the server. No route reaches it. It takes DATABASE_URL.
 *
 *   node apps/api/src/assistant/operator.ts status
 *   node apps/api/src/assistant/operator.ts on
 *   node apps/api/src/assistant/operator.ts off [incident]
 *   node apps/api/src/assistant/operator.ts allow <group-id>
 *   node apps/api/src/assistant/operator.ts disallow <group-id>
 *   node apps/api/src/assistant/operator.ts block <message-id> [incident]
 *
 * `block` keeps a message from ever being read by Sync again, empties every turn that read it, stopping one that is
 * running, and removes what Sync had suggested from it.
 */
import { fileURLToPath } from "node:url";
import { createAccess, createWishes } from "@sync-stellar/assistant/postgres";
import { createPool } from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import { uuidSchema } from "@sync-stellar/schemas";
import type { Pool } from "@sync-stellar/ledger";
import { createStore } from "./store.ts";

const usage = () => new Refusal("REQUEST_INVALID", { field: "USAGE" });
const id = (value: string | undefined): string => {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw usage();
  return parsed.data;
};
const unused = () => { throw new Error("an operator's command seals and opens nothing"); };

export async function operate(deps: { pool: Pool }, args: readonly string[]): Promise<string> {
  const [command, first, second] = args;
  const access = createAccess(deps.pool);
  const cipher = { seal: unused, open: unused };
  if (command === "status" && args.length === 1) {
    const store = createStore(deps.pool);
    const { waiting, oldestSeconds } = await store.waiting(true);
    return `switch ${await store.everythingOn() ? "on" : "off"}; waiting ${waiting}, oldest ${oldestSeconds}s; money left ${await store.money()}; answers cut off today ${await store.cutOffToday()}`;
  }
  if (command === "on" && args.length === 1) {
    await access.setEverything(true);
    return "Sync's AI is on";
  }
  if (command === "off" && (args.length === 1 || (args.length === 2 && first === "incident"))) {
    await access.setEverything(false, first === "incident" ? "INCIDENT" : "OPERATOR");
    return "Sync's AI is off; open questions were stopped";
  }
  if ((command === "allow" || command === "disallow") && args.length === 2) {
    await access.allowGroup(id(first), command === "allow");
    return command === "allow" ? "the group may switch Sync on" : "Sync is closed to the group";
  }
  if (command === "block" && (args.length === 2 || (args.length === 3 && second === "incident"))) {
    const messageId = id(first);
    await createWishes(deps.pool, cipher).block(messageId, second === "incident" ? "INCIDENT" : "PERSON");
    return "the message is blocked";
  }
  throw usage();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set");
  const pool = createPool(process.env.DATABASE_URL);
  try {
    console.log(await operate({ pool }, process.argv.slice(2)));
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`${error.code} ${JSON.stringify(error.detail)}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
