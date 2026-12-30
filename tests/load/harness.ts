/**
 * Local workloads against the real API server over TCP, Postgres and the execution worker. The chain is a fixture, so
 * its calls are reported as "external fixture" and say nothing about a network. Public testnet timing is opt-in.
 */
import { randomUUID } from "node:crypto";
import { createActor, createDatabase, ORIGIN, testServer, type Actor } from "../../apps/api/test/support.ts";
import { createChainClient, type RpcPort } from "../../packages/chain-stellar/src/index.ts";
import { harness, seededDatabase } from "../integration/workers/support.ts";
import { recorder } from "./stats.ts";

export interface LoadOptions {
  /** Isolated group chats running at once. */
  groups: number;
  /** Messages per group, and samples for each other workload. */
  samples: number;
  /** Also time read-only calls to public testnet services. */
  external?: boolean;
}

type Recorder = ReturnType<typeof recorder>;

async function chats(record: Recorder, options: LoadOptions) {
  const db = await createDatabase();
  const app = await testServer(db.pool, { stream: { heartbeatMs: 5000 } });
  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const request = async (actor: Actor, path: string, body?: unknown) => {
      const response = await fetch(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { cookie: `sync_session=${actor.token}`, ...(body === undefined ? {} : { origin: ORIGIN, "content-type": "application/json", "idempotency-key": randomUUID() }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) throw new Error(`${path} ${response.status}`);
      return response.json() as Promise<{ id: string; seq: string }>;
    };

    const rooms = await Promise.all(Array.from({ length: options.groups }, async (_, i) => {
      const actor = await createActor(db.pool, `load ${i}`);
      const groupId = (await request(actor, "/v1/groups", { name: `load ${i}` })).id;
      const abort = new AbortController();
      const stream = await fetch(`${base}/v1/groups/${groupId}/events`, { headers: { cookie: `sync_session=${actor.token}`, accept: "text/event-stream" }, signal: abort.signal });
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      /** Resolves once the stream has carried the text. */
      const received = async (text: string) => {
        while (!buffer.includes(text)) {
          const { value, done } = await reader.read();
          if (done) throw new Error("stream ended");
          buffer += value;
        }
        buffer = buffer.slice(buffer.indexOf(text) + text.length);
      };
      return { actor, groupId, received, close: () => abort.abort() };
    }));

    await Promise.all(rooms.map(async (room) => {
      for (let i = 0; i < options.samples; i++) {
        await record.local("GET group", () => request(room.actor, `/v1/groups/${room.groupId}`));
        const text = `load-${randomUUID()}`;
        // From the post until the same group's stream carries it, which includes the acknowledgement.
        await record.local("message to SSE", async () => {
          const arrived = room.received(text);
          await record.local("message acknowledged", () => request(room.actor, `/v1/groups/${room.groupId}/messages`, { text }));
          await arrived;
        });
      }
    }));
    rooms.forEach((room) => room.close());
  } finally {
    await app.close();
    await db.drop();
  }
}

async function executions(record: Recorder, options: LoadOptions) {
  const db = await seededDatabase();
  try {
    const t = harness(db);
    const port = t.rpc.asPort();
    const timed = Object.fromEntries(Object.entries(port).map(([name, fn]) =>
      [name, (...args: unknown[]) => record.external(`fixture rpc ${name}`, () => (fn as (...a: unknown[]) => Promise<unknown>)(...args))])) as unknown as RpcPort;
    const processor = t.make({ client: createChainClient({ rpcUrl: "https://fixture.invalid", server: timed }) });
    for (let i = 0; i < options.samples; i++) {
      const { executionId } = await t.queue();
      await record.local("execution, queued to reconciled", async () => {
        const done = await processor.process(executionId);
        if (done.state !== "RECONCILED") throw new Error(`execution ended ${done.state}`);
      });
    }
  } finally {
    await db.drop();
  }
}

/** Reads only, one at a time, no credentials. A failure is counted, not retried. */
async function publicServices(record: Recorder, samples: number) {
  const rpc = (method: string) => fetch("https://soroban-testnet.stellar.org", {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15_000), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  });
  const calls: [string, () => Promise<Response>][] = [
    ["testnet rpc getLatestLedger", () => rpc("getLatestLedger")],
    ["attestation sandbox lookup", () => fetch(`https://iris-api-sandbox.circle.com/v2/messages/26?transactionHash=0x${"0".repeat(64)}`, { signal: AbortSignal.timeout(15_000) })],
  ];
  for (let i = 0; i < samples; i++) {
    for (const [name, call] of calls) {
      await record.external(name, async () => {
        const response = await call();
        await response.arrayBuffer();
        // The lookup of a hash that does not exist answers 404.
        if (!response.ok && response.status !== 404) throw new Error(`status ${response.status}`);
      }).catch(() => {});
    }
  }
}

export async function runLoad(options: LoadOptions) {
  const record = recorder();
  await chats(record, options);
  await executions(record, options);
  if (options.external) await publicServices(record, options.samples);
  return record.report();
}
