/* eslint-disable @typescript-eslint/no-explicit-any -- RPC shapes are passed through as they are between two processes. */
/**
 * One execution worker in its own process, built from the real processor. At the named fault point it writes "AT" and
 * stops dead, so the test can SIGKILL it exactly there. Nothing in the worker is changed to make this possible.
 */
import { appendFileSync, existsSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { createChainClient, type Checkpoint, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { createPool } from "../../../packages/ledger/src/index.ts";
import { createProcessor } from "../../../workers/execution/src/processor.ts";
import { chainOverIpc } from "./chain.ts";
import { Keypair, rpc } from "../../../packages/chain-stellar/node_modules/@stellar/stellar-sdk/lib/esm/index.js";

export type FaultPoint =
  | "dispatch_read" | "admitting" | Checkpoint | "after_sign" | "before_send" | "after_send_unrecorded" | "pending_poll"
  | "confirmation_received" | "before_commit" | "after_commit";

export interface WorkerInit {
  readonly databaseUrl: string;
  /** Absent: the fault-injection chain over IPC. Present: a real Soroban RPC. */
  readonly rpc?: { readonly url: string; readonly passphrase: string };
  readonly contracts: { vault: string; mandate: string; authority: string };
  readonly agentSecret: string;
  readonly sourceSecret: string;
  readonly fault: { readonly point: FaultPoint; readonly nth: number } | null;
  readonly maxTicks: number;
  /** Every RPC call is appended here before it is made, so the line survives a kill at any later instant. */
  readonly callLog?: string;
  /** A barrier, not a kill: the worker stops at its first hit of the point until the file exists. */
  readonly gate?: { readonly point: FaultPoint; readonly file: string };
}

const pg = createRequire(new URL("../../../packages/ledger/package.json", import.meta.url))("pg");

async function main(init: WorkerInit): Promise<void> {
  const seen: Record<string, number> = {};
  const hit = (point: FaultPoint): void => {
    seen[point] = (seen[point] ?? 0) + 1;
    if (init.gate?.point === point && seen[point] === 1) {
      writeSync(1, "AT\n");
      const clock = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(init.gate.file)) Atomics.wait(clock, 0, 0, 50);
    }
    if (init.fault?.point !== point || seen[point] !== init.fault.nth) return;
    writeSync(1, "AT\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };

  // Every state change is one database commit, and the outbox read is how work is dispatched.
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: unknown, ...args: any[]) {
    const text = typeof args[0] === "string" ? args[0] : "";
    if (text === "COMMIT") {
      hit("before_commit");
      return query.apply(this, args).then((value: unknown) => { hit("after_commit"); return value; });
    }
    const done = args.at(-1);
    if (text.includes("ORDER BY CASE WHEN state IN") && typeof done === "function") {
      args[args.length - 1] = (...result: unknown[]) => { hit("dispatch_read"); done(...result); };
    }
    return query.apply(this, args);
  };

  const real = init.rpc ? new rpc.Server(init.rpc.url, { allowHttp: init.rpc.url.startsWith("http://") }) : null;
  const inner = (real ?? chainOverIpc()) as any;
  const port: any = {};
  // Written synchronously: the line is in the file before the call leaves this process.
  const note = (method: string, txHash: string | null = null, fn?: string): void => {
    if (init.callLog) appendFileSync(init.callLog, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, method, txHash, ...(fn ? { fn } : {}) })}\n`);
  };
  for (const name of ["getNetwork", "getLatestLedger", "getAccount", "getLedgerEntries"]) {
    port[name] = (...args: unknown[]) => { note(name); return inner[name](...args); };
  }
  port.simulateTransaction = (tx: any, ...rest: unknown[]) => {
    const fn = String(tx.operations[0]?.func?.value?.functionName);
    if (fn === "active") hit("admitting");
    note("simulateTransaction", null, fn);
    return inner.simulateTransaction(tx, ...rest);
  };
  // Over IPC the fault-injection chain records calls itself; a real RPC cannot, so the worker reports them.
  const report = (method: string, hash: string): void => {
    note(method, hash);
    if (real) process.send!({ type: "call", method, hash });
  };
  port.sendTransaction = async (tx: any) => {
    hit("before_send");
    report("sendTransaction", Buffer.from(tx.hash()).toString("hex"));
    const response = await inner.sendTransaction(tx);
    hit("after_send_unrecorded");
    return response;
  };
  port.getTransaction = async (hash: string) => {
    report("getTransaction", hash);
    const found = await inner.getTransaction(hash);
    if (found.status === "NOT_FOUND") hit("pending_poll");
    if (found.status === "SUCCESS") hit("confirmation_received");
    return found;
  };

  const agent = Keypair.fromSecret(init.agentSecret);
  const source = init.sourceSecret === init.agentSecret ? agent : Keypair.fromSecret(init.sourceSecret);
  let signs = 0;
  const sign = source.sign.bind(source);
  source.sign = (data: Buffer) => {
    const signature = sign(data);
    signs++;
    hit("after_sign");
    return signature;
  };

  const pool = createPool(init.databaseUrl);
  const processor = createProcessor({
    pool,
    client: createChainClient(init.rpc
      ? { rpcUrl: init.rpc.url, passphrase: init.rpc.passphrase, server: port as RpcPort }
      : { rpcUrl: "https://fixture.invalid", server: port as RpcPort }),
    deployment: init.contracts, agent, source, maxFeeStroops: init.rpc ? 10_000_000n : 100_000n,
    poll: init.rpc ? { attempts: 30, intervalMs: 1000 } : { attempts: 2, intervalMs: 1 },
    checkpoint: hit,
    log: (line) => writeSync(2, `${line}\n`),
  });

  for (let i = 0; i < init.maxTicks; i++) {
    await processor.tick();
    const { rows } = await pool.query(
      `SELECT 1 FROM executions WHERE NOT (state IN ('RECONCILED','FAILED','REJECTED') OR (state = 'CONFIRMED' AND denial_code IS NOT NULL))`);
    if (rows.length === 0) break;
    await new Promise((done) => setTimeout(done, 20));
  }
  await pool.end();
  writeSync(1, `DONE ${JSON.stringify({ signs, seen })}\n`);
  process.disconnect();
}

process.once("message", (init: WorkerInit) => {
  main(init).catch((error: Error) => {
    writeSync(2, `worker process failed: ${error.stack}\n`);
    process.exit(1);
  });
});
