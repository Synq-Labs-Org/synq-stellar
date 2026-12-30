/** The page's side of the prover worker: the wallet's `PrivateProver`, answered from the worker. */
import type { PrivateProver } from "@sync-stellar/private-wallet/prover";
import type { EngineCall, EngineReply } from "./engine-protocol.ts";
import { PrivateFailure } from "./errors.ts";
import workerUrl from "./engine.worker.ts?worker&url";

type Policy = { createScriptURL(url: string): string };
let policy: Policy | null = null;
/** The built page takes a worker's address only from a Trusted Types policy; this one gives out the one address. */
function trusted(): string {
  const types = (globalThis as { trustedTypes?: { createPolicy(name: string, rules: { createScriptURL(url: string): string }): Policy } }).trustedTypes;
  if (!types) return workerUrl;
  policy ??= types.createPolicy("sync-private-engine", { createScriptURL: (url) => { if (url !== workerUrl) throw new TypeError("refused"); return url; } });
  return policy.createScriptURL(workerUrl);
}

export function startEngine(onProgress: (part: number | null) => void): PrivateProver & { stop(): void } {
  let worker: Worker | null = null;
  let next = 0;
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  const stop = () => {
    worker?.terminate();
    worker = null;
    for (const w of waiting.values()) w.reject(new PrivateFailure("PROVER_FAILED"));
    waiting.clear();
  };
  function start(): Worker {
    const made = new Worker(trusted(), { type: "module" });
    made.onmessage = ({ data }: MessageEvent<EngineReply>) => {
      if ("progress" in data) return onProgress(data.progress < 1 ? data.progress : null);
      const found = waiting.get(data.id);
      waiting.delete(data.id);
      if ("error" in data) found?.reject(new PrivateFailure("PROVER_FAILED"));
      else found?.resolve(data.value);
    };
    made.onerror = stop;
    return made;
  }
  const call = (method: keyof PrivateProver) => (...args: unknown[]) => new Promise<never>((resolve, reject) => {
    worker ??= start();
    const id = next++;
    waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
    worker.postMessage({ id, method, args } satisfies EngineCall);
  });
  return {
    derive: call("derive"), oc: call("oc"), leaf: call("leaf"), nullifier: call("nullifier"), root: call("root"), path: call("path"),
    spend: call("spend"), verify: call("verify"), stop,
  };
}
