/**
 * What only an operator may do, from a shell on the server. No route reaches any of it. It takes the API's environment
 * (DATABASE_URL, STELLAR_RPC_URL, the payment variables) and sends nothing.
 *
 *   node apps/api/src/payments/operator.ts credit <stroops> <reference>
 *   node apps/api/src/payments/operator.ts grant <user-id> <max-fee-stroops> <hours>
 *   node apps/api/src/payments/operator.ts resolve <intent-id> CONFIRMED|FAILED <operator> <evidence>
 */
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createChainClient } from "@sync-stellar/chain-stellar";
import { createPool } from "@sync-stellar/conversation";
import { Refusal, STELLAR_TESTNET_EPOCH } from "@sync-stellar/domain";
import type { RelyingParty } from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import { creditBudget, type PaymentEngine } from "@sync-stellar/payments";
import { composeSwaps } from "../swaps/compose.ts";
import { swapsFromEnv, type SwapOptions } from "../swaps/config.ts";
import { composePayments } from "./compose.ts";
import { paymentsFromEnv } from "./config.ts";

const usage = () => new Refusal("REQUEST_INVALID", { field: "USAGE" });
const amount = (text: string | undefined): bigint => {
  if (!text || !/^[1-9][0-9]{0,17}$/.test(text)) throw usage();
  return BigInt(text);
};

/** The engine that holds a payment, or the one that holds a swap: neither reads the other's. */
export function operatorEngines(deps: Parameters<typeof composePayments>[0] & { swaps: SwapOptions }): (swap: boolean) => PaymentEngine {
  return (swap) => {
    const payments = composePayments(deps);
    if (!swap) return payments.payments.engine;
    const { engine } = composeSwaps({ ...deps, payments, paymentOptions: deps.options, options: deps.swaps });
    if (!engine) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "SWAP_CONTRACT_NOT_DEPLOYED" });
    return engine;
  };
}

export async function operate(deps: { pool: Pool; networkId: string; engine?: (swap: boolean) => PaymentEngine }, args: readonly string[]): Promise<string> {
  const [command, ...rest] = args;
  const { pool, networkId } = deps;
  if (command === "credit" && rest.length === 2) {
    await creditBudget(pool, networkId, amount(rest[0]), rest[1]!);
    return "credited";
  }
  if (command === "grant" && rest.length === 3) {
    const [userId, fee, hours] = rest as [string, string, string];
    const id = randomUUID();
    await pool.query(
      `INSERT INTO activation_grants (id, user_id, network_id, epoch, source, max_fee_stroops, state, expires_at)
       VALUES ($1,$2,$3,$4,'TESTNET_BUDGET',$5,'GRANTED', now() + make_interval(hours => $6))`,
      [id, userId, networkId, STELLAR_TESTNET_EPOCH, amount(fee).toString(), Number(amount(hours))]);
    return id;
  }
  if (command === "resolve" && rest.length === 4 && deps.engine) {
    const [id, outcome, operator, evidence] = rest as [string, string, string, string];
    if (outcome !== "CONFIRMED" && outcome !== "FAILED") throw usage();
    const { rows } = await pool.query<{ swap: boolean }>("SELECT terms->>'kind' = 'SWAP' AS swap FROM payment_intents WHERE id = $1", [id]);
    return (await deps.engine(rows[0]?.swap === true).resolve(id, { outcome, operator, evidence })).state;
  }
  throw usage();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = paymentsFromEnv(process.env, []);
  if (!options || !process.env.DATABASE_URL) throw new Error("DATABASE_URL and the payment variables must be set");
  const pool = createPool(process.env.DATABASE_URL);
  const client = createChainClient({ rpcUrl: process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org" });
  const origin = new URL(process.env.PUBLIC_ORIGIN || "http://localhost:5173").origin;
  const relyingParty: RelyingParty = { rpId: new URL(origin).hostname, rpName: "Sync", origins: [origin] };
  const engine = operatorEngines({ pool, client, relyingParty, pins: null, options, swaps: swapsFromEnv(process.env) });
  try {
    console.log(await operate({ pool, networkId: client.network.networkId, engine }, process.argv.slice(2)));
  } finally {
    await pool.end();
  }
}
