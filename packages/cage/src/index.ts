/**
 * The cage for the AI worker: a fresh process for each question that has no network, no files but its own, no way to
 * start or signal programs and bounded memory, time and output. There is no uncaged way to run a job: a caller gets
 * `run` only from `openCage`, after the self-check has passed. When that fails the AI is off.
 */
import { missingTools, type Limits } from "./command.ts";
import { runtimeFiles } from "./runtime-files.ts";
import { selfCheck } from "./self-check.ts";
import { session, type Job } from "./session.ts";

export type { Limits } from "./command.ts";
export { CageError, type CageFailure, type Job, type Step } from "./session.ts";

/** The AI is off. `checks` are our own names for what did not hold. */
export class CageUnavailable extends Error {
  readonly checks: string[];
  constructor(checks: string[]) {
    super(`the cage is not available: ${checks.join(", ")}`);
    this.name = "CageUnavailable";
    this.checks = checks;
  }
}

export const DEFAULT_LIMITS: Limits = Object.freeze({
  wallMs: 30_000, cpuSeconds: 15, memoryMb: 384, openFiles: 64,
  maxLineBytes: 256_000, maxLines: 200, maxTotalBytes: 2_000_000,
});

export type Cage = { run: (job: Job, limits?: Limits) => Promise<void> };

export async function openCage(): Promise<Cage> {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new CageUnavailable(["no cage for this system"]);
  const missing = missingTools();
  if (missing.length > 0) throw new CageUnavailable(missing.map((file) => `missing ${file}`));
  const runtime = await runtimeFiles().catch(() => {
    throw new CageUnavailable(["could not list what Node needs"]);
  });
  const failed = await selfCheck(runtime);
  if (failed.length > 0) throw new CageUnavailable(failed);
  return Object.freeze({ run: (job: Job, limits: Limits = DEFAULT_LIMITS) => session(runtime, job, limits, true) });
}
