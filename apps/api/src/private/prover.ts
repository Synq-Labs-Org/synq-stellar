/** The prover as the server uses it: the same calls as the wallet package's, answered by the worker thread. */
import { Worker } from "node:worker_threads";
import { Refusal } from "@sync-stellar/domain";
import type { PrivateProver } from "@sync-stellar/private-wallet";

const METHODS = ["derive", "oc", "leaf", "nullifier", "root", "path", "spend", "verify"] as const;

export function workerProver(directory: string): { prover: PrivateProver; close(): Promise<void> } {
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let worker: Worker | null = null;
  let next = 0;

  const fail = () => {
    worker = null;
    for (const call of waiting.values()) call.reject(new Refusal("CAPABILITY_UNAVAILABLE", { capability: "private.prover" }));
    waiting.clear();
  };
  function start(): Worker {
    const made = new Worker(new URL("./prover-worker.ts", import.meta.url), { workerData: { directory } });
    made.on("message", ({ id, value, failed }: { id: number; value?: unknown; failed?: boolean }) => {
      const call = waiting.get(id);
      waiting.delete(id);
      if (!waiting.size) made.unref();
      if (failed) call?.reject(new Refusal("CAPABILITY_UNAVAILABLE", { capability: "private.prover" }));
      else call?.resolve(value);
    });
    made.on("error", fail);
    made.on("exit", fail);
    return made;
  }
  const call = (method: string) => (...args: unknown[]) => new Promise<unknown>((resolve, reject) => {
    worker ??= start();
    const id = next++;
    waiting.set(id, { resolve, reject });
    worker.ref();
    worker.postMessage({ id, method, args });
  });

  return {
    prover: Object.fromEntries(METHODS.map((m) => [m, call(m)])) as unknown as PrivateProver,
    async close() { await worker?.terminate(); },
  };
}
