/**
 * An {@link Estimator} that runs a local program (contracts/tests/fork/estimate.rs, built with
 * `cargo build --release -p sync-tests --features fork --example estimate`): the request on stdin, the estimate on
 * stdout. No shell, and nothing of this process's environment but PATH, which the program needs to run `node`.
 */
import { spawn } from "node:child_process";
import { Refusal } from "@sync-stellar/domain";
import { parseEstimate, type Estimator } from "./estimate.ts";

export interface ProcessEstimatorOptions {
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /** The end of a failed run's stderr, which may echo the request. It is not put in the refusal. */
  readonly onStderr?: (text: string) => void;
}

export function localProcessEstimator(command: string, options: ProcessEstimatorOptions = {}): Estimator {
  const timeoutMs = options.timeoutMs ?? 90_000;
  const maxBytes = options.maxOutputBytes ?? 1_048_576;
  return (request) => new Promise((resolve, reject) => {
    // Its own process group, so that what it started stops with it.
    const child = spawn(command, [...(options.args ?? [])], { shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "" } });
    const chunks: Buffer[] = [];
    let size = 0, stderr = "", done = false;
    const finish = (settle: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      settle();
    };
    const stop = (code: string) => finish(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
      child.stderr.destroy();
      reject(new Refusal(code));
    });
    const timer = setTimeout(() => stop("ESTIMATOR_TIMEOUT"), timeoutMs);
    child.stdout.on("data", (data: Buffer) => {
      size += data.length;
      if (size > maxBytes) return stop("ESTIMATOR_OUTPUT_TOO_LARGE");
      chunks.push(data);
    });
    child.stderr.on("data", (data: Buffer) => (stderr = (stderr + data.toString()).slice(-600)));
    child.on("error", () => finish(() => reject(new Refusal("ESTIMATOR_FAILED", { why: "could not start" }))));
    child.on("close", (code) => finish(() => {
      if (code !== 0) {
        options.onStderr?.(stderr);
        return reject(new Refusal("ESTIMATOR_FAILED", { exit: String(code) }));
      }
      try {
        resolve(parseEstimate(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      } catch (error) {
        reject(error instanceof Refusal ? error : new Refusal("ESTIMATE_BAD_OUTPUT"));
      }
    }));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
  });
}
