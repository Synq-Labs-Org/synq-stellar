/**
 * What only an operator may do, from a shell on the server: look at withdrawal transactions whose result is unknown and
 * settle one the chain has decided. No route reaches it, and it sends nothing. It takes the workers' environment
 * (DATABASE_URL, STELLAR_RPC_URL, SIGNED_BYTES_KEYS, GROUP_WASM_HASHES).
 *
 *   node apps/api/src/held-withdrawals/operator.ts list
 *   node apps/api/src/held-withdrawals/operator.ts show <execution-id>
 *   node apps/api/src/held-withdrawals/operator.ts settle <execution-id> paid|cancelled|not-landed <operator> <reason>
 */
import { fileURLToPath } from "node:url";
import { createChainClient } from "@sync-stellar/chain-stellar";
import { createPool } from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import { parseWasmPins } from "@sync-stellar/ledger";
import { examine, listHeld, settle, type Outcome, type ProofDeps } from "./proof.ts";

const usage = () => new Refusal("REQUEST_INVALID", { field: "USAGE" });
const OUTCOMES: readonly string[] = ["paid", "cancelled", "not-landed"] satisfies Outcome[];

export async function operate(deps: ProofDeps, args: readonly string[]): Promise<string> {
  const [command, ...rest] = args;
  if (command === "list" && rest.length === 0) {
    const held = await listHeld(deps.pool);
    if (!held.length) return "no withdrawal transaction is unresolved";
    return held.map((h) => `${h.executionId} ${h.kind} ${h.action} request=${h.requestId} vault=${h.vault} ${h.state} since=${h.since}`).join("\n");
  }
  if (command === "show" && rest.length === 1) {
    const { evidence, proven, missing } = await examine(deps, rest[0]!);
    const verdict = proven ? `PROVEN: ${proven}` : `NOT PROVEN, missing:\n${missing.map((m) => `  - ${m}`).join("\n")}`;
    return `${JSON.stringify(evidence, null, 2)}\n${verdict}`;
  }
  if (command === "settle" && rest.length === 4) {
    const [executionId, outcome, operator, reason] = rest as [string, string, string, string];
    if (!OUTCOMES.includes(outcome)) throw usage();
    const done = await settle(deps, { executionId, outcome: outcome as Outcome, operator, reason });
    return done.already ? `already settled as ${done.outcome} by ${done.operator} at ${done.at}; nothing changed` : `settled as ${done.outcome}`;
  }
  throw usage();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set");
  const pool = createPool(process.env.DATABASE_URL);
  const client = createChainClient({ rpcUrl: process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org" });
  try {
    console.log(await operate({ pool, client, pins: parseWasmPins(process.env.GROUP_WASM_HASHES) }, process.argv.slice(2)));
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`${error.code} ${JSON.stringify(error.detail)}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
