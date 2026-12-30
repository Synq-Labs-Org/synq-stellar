/** Starting, watching and killing worker processes. */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import type { WorkerInit } from "./worker-process.ts";

export interface Worker {
  readonly pid: number;
  /** Resolves when the worker is stopped at its fault point. Rejects if it exits without reaching it. */
  readonly atFault: Promise<void>;
  /** Resolves with the worker's report once it has finished. */
  readonly done: Promise<{ signs: number; seen: Record<string, number> }>;
  kill(): Promise<NodeJS.Signals | null>;
}

const live = new Set<ChildProcess>();
export const killAll = (): void => { for (const child of live) child.kill("SIGKILL"); };

export function startWorker(init: WorkerInit, wire: (child: ChildProcess) => void): Worker {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./worker-process.ts", import.meta.url))], { stdio: ["ignore", "pipe", "inherit", "ipc"] });
  live.add(child);
  const exit = once(child, "exit").then(([, signal]) => { live.delete(child); return signal as NodeJS.Signals | null; });
  wire(child);
  let output = "";
  let reached!: () => void;
  let missed!: (e: Error) => void;
  let finished!: (v: { signs: number; seen: Record<string, number> }) => void;
  let failed!: (e: Error) => void;
  const atFault = new Promise<void>((resolve, reject) => { reached = resolve; missed = reject; });
  const done = new Promise<{ signs: number; seen: Record<string, number> }>((resolve, reject) => { finished = resolve; failed = reject; });
  atFault.catch(() => {});
  done.catch(() => {});
  child.stdout!.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    if (/^AT$/m.test(output)) reached();
    const report = /^DONE (.*)$/m.exec(output);
    if (report) finished(JSON.parse(report[1]!));
  });
  child.once("close", (code, signal) => {
    missed(new Error(`worker never reached its fault point (exit ${code ?? signal}) ${output}`));
    failed(new Error(`worker exited ${code ?? signal} without finishing`));
  });
  child.send(init);
  return { pid: child.pid!, atFault, done, kill: () => { child.kill("SIGKILL"); return exit; } };
}
