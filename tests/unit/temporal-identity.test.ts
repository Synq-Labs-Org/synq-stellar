/** Temporal names a process `pid@hostname` unless told otherwise, and a machine's name can carry its owner's. */
import { hostname } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createDcaWorker } from "../../packages/dca/src/temporal.ts";
import { connectClient } from "../../workers/workflow/src/client.ts";
import { createWorker } from "../../workers/workflow/src/worker.ts";

const made = vi.hoisted(() => ({ identities: [] as unknown[] }));
const connection = { close: async () => {} };
vi.mock("../../workers/workflow/node_modules/@temporalio/client", async (real) => ({
  ...(await real<object>()),
  Connection: { connect: async () => connection },
  Client: class { constructor(options: { identity?: string }) { made.identities.push(options.identity); } },
}));
vi.mock("../../workers/workflow/node_modules/@temporalio/worker", () => ({
  NativeConnection: { connect: async () => connection },
  Worker: { create: async (options: { identity?: string }) => { made.identities.push(options.identity); return {}; } },
}));

describe("what a process calls itself to Temporal", () => {
  it("is its role and process id, never the hostname", async () => {
    await connectClient("fixture:7233");
    await createWorker({ address: "fixture:7233", activities: {} as never });
    await createDcaWorker({ address: "fixture:7233", activities: {} as never });
    expect(made.identities).toEqual([`sync-client-${process.pid}`, `sync-worker-${process.pid}`, `sync-worker-${process.pid}`]);
    expect(made.identities.join()).not.toContain(hostname());
  });
});
