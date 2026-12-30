import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import { expect, test } from "vitest";
import { createEventHub } from "./subscribe.ts";

class FakeClient extends EventEmitter {
  releases = 0;
  async query(sql: string): Promise<{ rows: unknown[] }> {
    if (!sql.startsWith("LISTEN")) throw new Error("reader failed");
    return { rows: [] };
  }
  release(): void {
    if (++this.releases > 1) throw new Error("Release called on client which has already been released to the pool.");
  }
}

/** The first connection is the listener. Every reader connection fails, which ends the subscription. */
async function hubWithListener() {
  const listener = new FakeClient();
  let first = true;
  const pool = {
    connect: async () => { if (first) { first = false; return listener; } throw new Error("reader failed"); },
    query: async () => { throw new Error("reader failed"); },
  } as unknown as Pool;
  const hub = createEventHub(pool, { pollMs: 5 });
  await expect(hub.subscribe("00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002").next()).rejects.toThrow("reader failed");
  return { hub, listener };
}

test("a connection error after close releases the client once", async () => {
  const { hub, listener } = await hubWithListener();
  await hub.close();
  expect(() => listener.emit("error", new Error("terminated"))).not.toThrow();
  expect(listener.releases).toBe(1);
});

test("closing after a connection error releases the client once", async () => {
  const { hub, listener } = await hubWithListener();
  listener.emit("error", new Error("terminated"));
  await hub.close();
  expect(listener.releases).toBe(1);
});
