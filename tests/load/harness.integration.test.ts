/** Checks that the harness counts and separates correctly. It asserts no timing and is not a load result. */
import { describe, expect, it, vi } from "vitest";
import { runLoad } from "./harness.ts";
import { covered, recorder, summarize } from "./stats.ts";

vi.setConfig({ testTimeout: 90_000 });

describe("load harness", () => {
  it("uses nearest rank and reports the sample count", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect(summarize(hundred)).toEqual({ n: 100, failed: 0, p50: 50, p95: 95, p99: 99, max: 100 });
    expect(summarize([], 2)).toEqual({ n: 0, failed: 2, p50: null, p95: null, p99: null, max: null });
  });

  it("takes outside time out of local time once, also for parallel calls", async () => {
    expect(covered([[0, 5], [3, 8], [10, 11]])).toBe(9);
    let now = 0;
    const record = recorder(() => now);
    await record.local("work", async () => {
      now += 2;
      await Promise.all([record.external("a", async () => { now += 10; }), record.external("b", async () => {})]);
      now += 3;
    });
    expect(record.report()["local work"]!.p50).toBe(5);
    expect(record.report()["external a"]!.n).toBe(1);
  });

  it("runs every workload with the expected number of samples and no failure", async () => {
    const report = await runLoad({ groups: 3, samples: 2 });
    const counts = (name: string) => [report[name]!.n, report[name]!.failed];
    for (const name of ["local GET group", "local message acknowledged", "local message to SSE"]) expect(counts(name), name).toEqual([6, 0]);
    expect(counts("local execution, queued to reconciled")).toEqual([2, 0]);
    expect(Object.keys(report).filter((k) => k.startsWith("external fixture rpc ")).length).toBeGreaterThan(3);
  });
});
