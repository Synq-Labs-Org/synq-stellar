import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EventEnvelope } from "@sync-stellar/plugin-sdk";
import { startStream } from "../src/sse.ts";
import { call, cookieOf, createActor, createDatabase, createSession, testServer, type Actor } from "./support.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
let app: FastifyInstance;
let base: string;

beforeAll(async () => {
  db = await createDatabase();
  app = await testServer(db.pool, { stream: { heartbeatMs: 100, pollMs: 50 } });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

async function setup() {
  const owner = await createActor(db.pool, "Owner");
  const groupId = (await call(app, owner, "POST", "/v1/groups", { name: "sse" })).json().id as string;
  return { owner, groupId };
}
const post = async (actor: Actor, groupId: string, text: string) =>
  expect((await call(app, actor, "POST", `/v1/groups/${groupId}/messages`, { text })).statusCode).toBe(200);

async function open(actor: Actor, groupId: string, lastEventId?: string) {
  const controller = new AbortController();
  const response = await fetch(`${base}/v1/groups/${groupId}/events`, {
    signal: controller.signal,
    headers: { accept: "text/event-stream", cookie: cookieOf(actor), ...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }) },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  const seqs = () => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
  /** Reads until the predicate holds or the server ends the stream. */
  async function until(done: () => boolean): Promise<void> {
    while (!done()) {
      const chunk = await reader.read();
      if (chunk.done) return;
      text += chunk.value;
    }
  }
  return { until, seqs, text: () => text, close: () => controller.abort() };
}

describe("event stream", () => {
  it("replays across a reconnect with no loss and no duplicate", async () => {
    const { owner, groupId } = await setup();
    for (let i = 0; i < 5; i++) await post(owner, groupId, `before ${i}`);
    const first = await open(owner, groupId);
    const writing = Promise.all(Array.from({ length: 20 }, (_, i) => post(owner, groupId, `during ${i}`)));
    await first.until(() => first.seqs().length >= 9);
    first.close();
    // Only what the client fully processed counts, as with EventSource.
    const seen = first.seqs().slice(0, 9);
    await writing;
    for (let i = 0; i < 5; i++) await post(owner, groupId, `while away ${i}`);
    const second = await open(owner, groupId, String(seen.at(-1)));
    await second.until(() => second.seqs().length >= 31 - seen.length);
    await post(owner, groupId, "live");
    await second.until(() => second.seqs().includes(32));
    second.close();
    expect([...seen, ...second.seqs()]).toEqual(Array.from({ length: 32 }, (_, i) => i + 1));
  });

  it("sends heartbeats and offers a polling page with the same cursor", async () => {
    const { owner, groupId } = await setup();
    const stream = await open(owner, groupId, "1");
    await stream.until(() => stream.text().includes(": heartbeat"));
    stream.close();
    await post(owner, groupId, "polled");
    const page = (await call(app, owner, "GET", `/v1/groups/${groupId}/events?after=1`)).json();
    expect([page.cursor, page.events.length]).toEqual(["2", 1]);
    const bad = await call(app, owner, "GET", `/v1/groups/${groupId}/events`, undefined, { accept: "text/event-stream", "last-event-id": "-1" });
    expect(bad.json().error.code).toBe("CURSOR_INVALID");
  });

  it("ends when the session expires during the stream and delivers nothing after", async () => {
    const { owner, groupId } = await setup();
    const short = { id: owner.id, token: (await createSession(db.pool, owner.id, 700)).token };
    const stream = await open(short, groupId);
    await stream.until(() => stream.seqs().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 800));
    await post(owner, groupId, "after expiry");
    await stream.until(() => false);
    expect(stream.text()).toContain('event: end\ndata: {"code":"SESSION_EXPIRED"}');
    expect(stream.seqs()).toEqual([1]);
  });

  it("ends on revocation and on removal from the group", async () => {
    for (const [sql, code] of [
      ["UPDATE sessions SET revoked_at = now() WHERE user_id = $1", "SESSION_EXPIRED"],
      ["UPDATE memberships SET status = 'LEFT' WHERE user_id = $1", "GROUP_NOT_FOUND"],
    ] as const) {
      const { owner, groupId } = await setup();
      const stream = await open(owner, groupId);
      await stream.until(() => stream.seqs().length === 1);
      await db.pool.query(sql, [owner.id]);
      await stream.until(() => false);
      expect(stream.text()).toContain(`data: {"code":"${code}"}`);
    }
  });

  it("stops reading from the source when the client does not drain, then drops it", async () => {
    let pulled = 0;
    let destroyed = false;
    const response = Object.assign(new EventEmitter(), {
      writableNeedDrain: false, writableEnded: false, writeHead: () => {}, end: () => {}, destroy: () => { destroyed = true; },
      write(chunk: string) {
        if (!chunk.startsWith("id:")) return true;
        this.writableNeedDrain = true;
        return false;
      },
    });
    const stream = startStream({
      response: response as unknown as ServerResponse,
      async *subscribe() {
        for (;;) yield { seq: String(++pulled) } as EventEnvelope;
      },
      recheck: async () => {}, expiresAt: new Date(Date.now() + 60_000), heartbeatMs: 10_000, drainTimeoutMs: 100, onFailure: () => {},
    });
    await stream.done;
    expect([pulled, destroyed]).toEqual([1, true]);
  });
});
