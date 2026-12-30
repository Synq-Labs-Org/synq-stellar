/**
 * A funding process of its own, so that the test can SIGKILL it. Its chain, source chain and attestation service are
 * the parent's, reached over IPC; Postgres and Temporal are real. At the checkpoint named in `killAt` it says so and
 * stops dead, holding everything, until it is killed.
 *
 *   burn   : one `submitBurn` with a throwaway key (the server-signed flow).
 *   worker : the product workflow worker with the product's funding activity.
 */
import { writeSync } from "node:fs";
import { createFunding, type Checkpoint, type FundingPorts } from "../../../packages/funding/src/index.ts";
import { privateKeyToAccount } from "../../../packages/funding/test/deps.ts";
import { createPool } from "../../../packages/ledger/src/index.ts";
import type { EvmCall, Hex } from "../../../plugins/cctp/src/index.ts";
import { createActivities } from "../../../workers/workflow/src/activities.ts";
import { createWorker } from "../../../workers/workflow/src/worker.ts";

const [role, databaseUrl, intentId, killAt, temporal, taskQueue] = process.argv.slice(2) as string[];
const say = (line: string) => writeSync(1, `${line}\n`);

let next = 0;
const waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
process.on("message", (m: { id: number; value?: unknown; error?: string }) => {
  const call = waiting.get(m.id)!;
  waiting.delete(m.id);
  if (m.error) call.reject(new Error(m.error));
  else call.resolve(m.value);
});
const remote = <T>(method: string, ...args: unknown[]) => new Promise<T>((resolve, reject) => {
  const id = ++next;
  waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
  process.send!({ id, method, args });
});

const facts = await remote<{ receiverWasmHash: string; now: number }>("facts");
const ports: FundingPorts = {
  receiverWasmHash: facts.receiverWasmHash,
  now: () => facts.now,
  route: () => remote("route"),
  attestations: { poll: (domain, tx) => remote("poll", domain, tx) },
  source: { receipt: (hash) => remote("receipt", hash), broadcast: (raw) => remote("broadcast", raw) },
  stellar: {
    isNonceUsed: (nonce) => remote("isNonceUsed", nonce),
    receiverConfig: (receiver) => remote("receiverConfig", receiver),
    vaultIntent: (vault, id) => remote("vaultIntent", vault, id),
    intentLive: (vault, id) => remote("intentLive", vault, id),
    balance: (asset, holder) => remote("balance", asset, holder),
    deposited: (intent) => remote("deposited", intent),
    events: (contracts, ledger) => remote("events", contracts, ledger),
    confirmedTx: (key) => remote("confirmedTx", key),
    execute: (action) => remote("execute", { ...action, args: action.args.map((a) => a.toXdr("base64")) }),
  },
};

const pool = createPool(databaseUrl!);
const funding = createFunding(pool, ports, {
  checkpoint: (point: Checkpoint) => {
    if (point !== killAt) return;
    say(`AT ${point}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  },
});

if (role === "burn") {
  const account = privateKeyToAccount(process.env.BURN_KEY as Hex);
  const done = await funding.submitBurn(intentId!, (call: EvmCall) => {
    say("SIGNED");
    return account.signTransaction({ ...call, type: "eip1559", nonce: 0, gas: 200_000n, maxFeePerGas: 25_000_000_000n, maxPriorityFeePerGas: 1n });
  });
  say(`DONE ${done.state}`);
  await pool.end();
  process.disconnect();
} else {
  const activities = createActivities({ pool, funding, now: () => facts.now });
  const { worker } = await createWorker({ address: temporal!, taskQueue: taskQueue!, activities });
  say("READY");
  await worker.run();
}
