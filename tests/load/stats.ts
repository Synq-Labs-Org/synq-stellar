/** Nearest-rank percentiles, and a recorder that keeps time spent waiting on outside calls apart from our own. */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

export interface Summary { n: number; failed: number; p50: number | null; p95: number | null; p99: number | null; max: number | null }

export function percentile(sorted: readonly number[], p: number): number | null {
  return sorted.length ? sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]! : null;
}

export function summarize(samples: readonly number[], failed = 0): Summary {
  const sorted = [...samples].sort((a, b) => a - b);
  return { n: sorted.length, failed, p50: percentile(sorted, 50), p95: percentile(sorted, 95), p99: percentile(sorted, 99), max: sorted.at(-1) ?? null };
}

/** Length covered by the intervals, so calls made in parallel are not counted twice. */
export function covered(intervals: readonly (readonly [number, number])[]): number {
  let total = 0;
  let end = -Infinity;
  for (const [from, to] of [...intervals].sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return total;
}

export function recorder(clock: () => number = () => performance.now()) {
  const samples = new Map<string, { ms: number[]; failed: number }>();
  const current = new AsyncLocalStorage<[number, number][]>();
  const bucket = (name: string) => samples.get(name) ?? samples.set(name, { ms: [], failed: 0 }).get(name)!;

  async function timed<T>(name: string, run: () => Promise<T>, took: (from: number, to: number) => number): Promise<T> {
    const from = clock();
    try {
      const value = await run();
      bucket(name).ms.push(took(from, clock()));
      return value;
    } catch (error) {
      bucket(name).failed++;
      throw error;
    }
  }

  return {
    /** One sample of our own work: elapsed time less whatever `external` calls inside it covered. */
    local<T>(name: string, run: () => Promise<T>): Promise<T> {
      const waits: [number, number][] = [];
      return current.run(waits, () => timed(`local ${name}`, run, (from, to) => to - from - covered(waits)));
    },
    /** One outside call, reported on its own. */
    external<T>(name: string, run: () => Promise<T>): Promise<T> {
      const waits = current.getStore();
      const from = clock();
      return timed(`external ${name}`, run, (a, b) => b - a).finally(() => waits?.push([from, clock()]));
    },
    report: (): Record<string, Summary> => Object.fromEntries([...samples].sort().map(([name, s]) => [name, summarize(s.ms, s.failed)])),
  };
}
