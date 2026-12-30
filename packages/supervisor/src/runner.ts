/**
 * Fan-out of child jobs, in process and in our own few lines: this package is loaded beside the API's keys, so it takes
 * no framework with it. Bounds, capabilities, lineage and time limits are not decided here (see task.ts); durability
 * belongs to Temporal.
 */
export interface ChildRunner {
  /**
   * Starts the jobs in order, no more than `concurrency` of them at once, and resolves when every started job has ended.
   * A limit that is not a number of at least 1 means one at a time. On abort, unstarted jobs stay unstarted. A job that
   * fails also stops further starts, and unless the run was aborted `run` then rejects. It sets no time limit of its own.
   */
  run(jobs: readonly (() => Promise<void>)[], options: { concurrency: number; signal: AbortSignal }): Promise<void>;
}

export const laneRunner: ChildRunner = Object.freeze({
  async run(jobs: readonly (() => Promise<void>)[], { concurrency, signal }: { concurrency: number; signal: AbortSignal }) {
    const limit = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
    let next = 0;
    let failed = false;
    // One lane per place under the limit, each taking the next job when its own has ended.
    const lane = async (): Promise<void> => {
      while (next < jobs.length && !failed && !signal.aborted) {
        try {
          // Wrapped so that a job that throws at once still lets the other lanes start, like one that rejects.
          await (async () => jobs[next++]!())();
        } catch {
          failed = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, lane));
    if (failed && !signal.aborted) throw new Error("child job failed");
  },
});
