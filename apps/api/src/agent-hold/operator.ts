/**
 * What only an operator may do, from a shell on the server: see why a lending agent is held for a group, and lift that
 * hold. No route reaches it, and it sends nothing. It takes DATABASE_URL.
 *
 *   node apps/api/src/agent-hold/operator.ts list
 *   node apps/api/src/agent-hold/operator.ts show <group-id>
 *   node apps/api/src/agent-hold/operator.ts lift <group-id> <execution-id>[,<execution-id>] <operator> <reason>
 *
 * The ids of `lift` are the ones `show` listed, so nothing is lifted that was not looked at.
 */
import { fileURLToPath } from "node:url";
import { createPool } from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import { heldGroups, lift, outstanding, type Mismatch } from "./review.ts";

const usage = () => new Refusal("REQUEST_INVALID", { field: "USAGE" });
const units = (atoms: string | null, asset: string) => {
  if (atoms === null) return "nothing that could be read";
  const [whole, part] = [BigInt(atoms) / 10_000_000n, (BigInt(atoms) % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "")];
  return `${whole}${part ? `.${part}` : ""} ${asset}`;
};
const line = (m: Mismatch) => `${m.executionId} ${m.at} ${m.action}\n  expected at least ${units(m.expectedAtoms, m.asset)}\n  seen     ${units(m.seenAtoms, m.asset)}`
  + (m.permissionUsed === false ? "\n  the permission to make the move was not marked as used" : "");

export async function operate(deps: { pool: Pool }, args: readonly string[]): Promise<string> {
  const [command, ...rest] = args;
  if (command === "list" && rest.length === 0) {
    const groups = await heldGroups(deps.pool);
    return groups.length ? groups.join("\n") : "no group's agent is held";
  }
  if (command === "show" && rest.length === 1) {
    const open = await outstanding(deps.pool, rest[0]!);
    return open.length ? open.map(line).join("\n") : "the agent is not held for this group";
  }
  if (command === "lift" && rest.length === 4) {
    const [groupId, ids, operator, reason] = rest as [string, string, string, string];
    const done = await lift(deps.pool, { groupId, executionIds: ids.split(","), operator, reason });
    return done.already ? "already lifted; nothing changed" : `lifted for ${done.covered.length} move(s); the group was told`;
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
