/**
 * Going down is quick, coming back is slow (LADDER.md), so that answers don't flicker between the model's and the app's.
 * After three failures in two minutes the model is left alone for a minute, then one question tries it. Falling again
 * within ten minutes doubles the wait, up to ten minutes.
 */
export const STEADY = { failures: 3, withinMs: 120_000, waitMs: 60_000, longestMs: 600_000, againMs: 600_000 } as const;

export function createSteady(now: () => number) {
  let failed: number[] = [];
  let wait: number = STEADY.waitMs;
  /** Zero while up. */
  let until = 0;
  let fell = -Infinity;
  /** While one question is trying it: until when no other may. */
  let trying = 0;

  return {
    /** May a question go to the model now? Saying yes while down spends the one try. */
    mayAsk(): boolean {
      const at = now();
      if (until === 0) return true;
      if (at < until || at < trying) return false;
      // A try that never reports is given up after the same wait.
      trying = at + STEADY.waitMs;
      return true;
    },
    worked(): void {
      // While down only the try counts: an older question that comes back late says nothing about now.
      if (until !== 0 && trying === 0) return;
      failed = [];
      until = 0;
      trying = 0;
    },
    failed(): void {
      const at = now();
      if (until !== 0) {
        if (trying !== 0) { until = at + wait; trying = 0; }
        return;
      }
      failed = [...failed.filter((then) => at - then < STEADY.withinMs), at];
      if (failed.length < STEADY.failures) return;
      wait = at - fell < STEADY.againMs ? Math.min(wait * 2, STEADY.longestMs) : STEADY.waitMs;
      fell = at;
      until = at + wait;
      failed = [];
    },
  };
}
export type Steady = ReturnType<typeof createSteady>;
