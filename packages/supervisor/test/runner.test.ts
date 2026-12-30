// The child runner: the limit, the order, what a failure and an abort do. LOCAL_UNIT.
import { describe, expect, it } from "vitest";
import { laneRunner } from "../src/index.ts";

/** Jobs that start when the runner says so and end when the test says so. */
function world(count: number) {
  const started: number[] = [];
  const ends: { done(): void; fail(): void }[] = [];
  const jobs = Array.from({ length: count }, (_, i) => () => new Promise<void>((done, reject) => {
    started.push(i);
    ends[i] = { done, fail: () => reject(new Error("job broke")) };
  }));
  return { jobs, started, ends };
}
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function start(jobs: readonly (() => Promise<void>)[], concurrency: number, controller = new AbortController()) {
  const run = { state: "running" as "running" | "resolved" | "rejected" };
  const done = laneRunner.run(jobs, { concurrency, signal: controller.signal }).then(
    () => { run.state = "resolved"; },
    (error: Error) => { run.state = "rejected"; return error; },
  );
  return { run, done, controller };
}

describe("child runner", () => {
  it("starts in order, never more than the limit at once, and fills a place as soon as it is free", async () => {
    const { jobs, started, ends } = world(5);
    const { run, done } = start(jobs, 2);
    expect(started).toEqual([0, 1]);
    ends[1]!.done();
    await settle();
    expect(started).toEqual([0, 1, 2]);
    ends[2]!.done();
    await settle();
    ends[3]!.done();
    await settle();
    expect(started).toEqual([0, 1, 2, 3, 4]);
    ends[4]!.done();
    await settle();
    expect(run.state).toBe("running");
    ends[0]!.done();
    await done;
    expect(run.state).toBe("resolved");
  });

  it.each([[0], [-1], [Number.NaN], [Number.POSITIVE_INFINITY], [1.9]])("runs one at a time, and runs them all, for a limit of %s", async (limit) => {
    const { jobs, started, ends } = world(3);
    const { run, done } = start(jobs, limit);
    for (let i = 0; i < 3; i++) {
      expect(started).toEqual([0, 1, 2].slice(0, i + 1));
      expect(run.state).toBe("running");
      ends[i]!.done();
      await settle();
    }
    await done;
    expect(run.state).toBe("resolved");
  });

  it("ends at once with no jobs", async () => {
    for (const limit of [0, 4]) await laneRunner.run([], { concurrency: limit, signal: new AbortController().signal });
  });

  it("starts nothing when already aborted", async () => {
    const { jobs, started } = world(3);
    const controller = new AbortController();
    controller.abort();
    await start(jobs, 2, controller).done;
    expect(started).toEqual([]);
  });

  it("after an abort starts no new job and waits for the running ones", async () => {
    const { jobs, started, ends } = world(4);
    const { run, done, controller } = start(jobs, 2);
    controller.abort();
    await settle();
    expect(run.state).toBe("running");
    ends[0]!.done();
    await settle();
    expect(run.state).toBe("running");
    ends[1]!.done();
    await done;
    expect(run.state).toBe("resolved");
    expect(started).toEqual([0, 1]);
  });

  it("after a failure starts no new job, waits for the running ones, then rejects", async () => {
    const { jobs, started, ends } = world(4);
    const { run, done } = start(jobs, 2);
    ends[0]!.fail();
    await settle();
    expect(run.state).toBe("running");
    ends[1]!.done();
    expect((await done)?.message).toBe("child job failed");
    expect(started).toEqual([0, 1]);
  });

  it("treats a job that throws at once like one that rejects", async () => {
    const { jobs, started, ends } = world(3);
    const broken = (): Promise<void> => { throw new Error("job broke"); };
    const { run, done } = start([broken, ...jobs], 2);
    expect(started).toEqual([0]);
    expect(run.state).toBe("running");
    ends[0]!.done();
    expect((await done)?.message).toBe("child job failed");
    expect(started).toEqual([0]);
  });

  it("does not report a failure of a run that was aborted", async () => {
    const { jobs, ends } = world(2);
    const { run, done, controller } = start(jobs, 2);
    controller.abort();
    ends[0]!.fail();
    ends[1]!.done();
    await done;
    expect(run.state).toBe("resolved");
  });

  it("sets no time limit of its own: a job that never ends holds the run open, abort or not", async () => {
    const { jobs } = world(1);
    const { run, controller } = start(jobs, 1);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(run.state).toBe("running");
  });
});
