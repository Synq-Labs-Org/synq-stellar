/**
 * Reload and reconnect. The server, the database and the web client's stream reader are the real ones; the connection
 * is cut from the client side or by restarting the server. Cards are appended directly here, to test the append rule
 * itself; financial.integration.test.ts has the ones the services produce.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { conversationPort } from "../../../apps/api/src/adapters/conversation.ts";
import { call, cookieOf, createActor, testServer, type Actor } from "../../../apps/api/test/support.ts";
import { openEventStream, type StreamEnd } from "../../../apps/web/src/lib/stream.ts";
import { appendEvent, createEventHub, readEvents } from "../../../packages/conversation/src/index.ts";
import type { ChatEvent } from "../../../packages/schemas/src/index.ts";
import { openStream } from "../tenancy/client.ts";
import { closeServer, createDatabase } from "../tenancy/database.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";

// Generous, so that a busy machine does not turn into a failure.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const STREAM = { heartbeatMs: 200, pollMs: 100 };
let db: Awaited<ReturnType<typeof createDatabase>>;
let app: Awaited<ReturnType<typeof testServer>>;
let base: string;

beforeAll(async () => {
  db = await createDatabase();
  app = await testServer(db.pool, { stream: STREAM });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(async () => {
  await closeServer(app);
  await db.drop();
});

async function setup(members = 1) {
  const owner = await createActor(db.pool, "Owner");
  const groupId = (await call(app, owner, "POST", "/v1/groups", { name: "recovery" })).json().id as string;
  const people = [owner];
  while (people.length < members) {
    const actor = await createActor(db.pool, `Member ${people.length}`);
    await joinGroupAsContact(async (by: Actor, path, body) => {
      const response = await call(app, by, "POST", path, body);
      expect(response.statusCode).toBe(200);
      return response.json();
    }, owner, { actor, userId: actor.id }, groupId);
    people.push(actor);
  }
  return { owner, people, groupId };
}
const post = (actor: Actor, groupId: string, text: string, key: string = randomUUID()) =>
  call(app, actor, "POST", `/v1/groups/${groupId}/messages`, { text }, { "idempotency-key": key });
const card = (actor: Actor, groupId: string, clientKey: string, state = "SUBMITTED") =>
  appendEvent(db.pool, actor.id, groupId, { kind: "TX_STATE", clientKey, payload: { executionId: clientKey, state } });
const stored = async (actor: Actor, groupId: string) => (await readEvents(db.pool, actor.id, groupId, { limit: 500 })).events;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));

/** The web client's reader, with the browser's cookie and a way to cut the connection. */
function client(actor: Actor, groupId: string) {
  const events: ChatEvent[] = [];
  const ends: StreamEnd[] = [];
  const resumed: (string | null)[] = [];
  let current = new AbortController();
  const close = openEventStream(groupId, { onEvent: (e) => events.push(e), onState: () => {}, onEnd: (r) => ends.push(r) }, {
    minDelayMs: 10, maxDelayMs: 50, idleMs: 10_000,
    fetch: (url, init) => {
      current = new AbortController();
      const headers = new Headers(init?.headers);
      resumed.push(headers.get("last-event-id"));
      headers.set("cookie", cookieOf(actor));
      return fetch(`${base}${url as string}`, { ...init, headers, signal: AbortSignal.any([init!.signal!, current.signal]) });
    },
  });
  return { events, ends, resumed, seqs: () => events.map((e) => e.seq), cut: () => current.abort(), close };
}
const has = (c: { events: ChatEvent[] }, n: number) => vi.waitFor(() => expect(c.events.length).toBeGreaterThanOrEqual(n), { timeout: 30_000, interval: 10 });
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

describe("reload", () => {
  it("rebuilds the same ordered messages and cards, each once, past one page", async () => {
    const { owner, groupId } = await setup();
    for (let i = 0; i < 130; i++) {
      if (i % 10 === 0) await card(owner, groupId, `tx-${i}`);
      else expect((await post(owner, groupId, `m${i}`)).statusCode).toBe(200);
    }
    const first = client(owner, groupId);
    await has(first, 131);
    first.close();
    const second = client(owner, groupId);
    await has(second, 131);
    await settle();
    second.close();
    expect(second.seqs()).toEqual(range(1, 131));
    expect(second.events).toEqual(first.events);
    expect(second.events).toEqual(await stored(owner, groupId));
    expect(second.resumed).toEqual([null]);
  });

  it("can be repeated more times than the stream limit allows open at once", async () => {
    const { owner, groupId } = await setup();
    for (let i = 0; i < 12; i++) {
      const c = client(owner, groupId);
      await has(c, 1);
      c.close();
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  });
});

describe("reconnect", () => {
  it("resumes from the last seen event while several members keep writing", async () => {
    const { owner, people, groupId } = await setup(3);
    const c = client(owner, groupId);
    await has(c, 3);
    let writing = true;
    const writer = async (actor: Actor, n: number) => {
      for (let i = 0; i < 25; i++) {
        if (i % 5 === 0) await card(actor, groupId, `tx-${n}-${i}`);
        else expect((await post(actor, groupId, `w${n}-${i}`)).statusCode).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 8));
      }
    };
    const writers = Promise.all(people.map(writer)).finally(() => { writing = false; });
    while (writing) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      c.cut();
    }
    await writers;
    await has(c, 78);
    await settle();
    c.close();
    expect(c.seqs()).toEqual(range(1, 78));
    expect(c.events).toEqual(await stored(owner, groupId));
    expect(c.resumed.length).toBeGreaterThan(3);
    expect(c.resumed.slice(1).every((cursor) => cursor !== null)).toBe(true);
  });

  it("carries on across a server restart, including what was written while it was down", async () => {
    const { owner, groupId } = await setup();
    const c = client(owner, groupId);
    await has(c, 1);
    const port = Number(new URL(base).port);
    await closeServer(app);
    await card(owner, groupId, "while-down", "UNKNOWN");
    app = await testServer(db.pool, { stream: STREAM });
    await app.listen({ host: "127.0.0.1", port });
    await has(c, 2);
    expect((await post(owner, groupId, "after restart")).statusCode).toBe(200);
    await has(c, 3);
    await settle();
    c.close();
    expect(c.seqs()).toEqual(range(1, 3));
  });

  it("still delivers after the database drops the notification connection", async () => {
    const { owner, groupId } = await setup();
    const c = client(owner, groupId);
    await has(c, 1);
    const dropped = await db.pool.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND query LIKE 'LISTEN%'", [db.name]);
    expect(dropped.rowCount).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 3; i++) expect((await post(owner, groupId, `after ${i}`)).statusCode).toBe(200);
    await has(c, 4);
    await settle();
    c.close();
    expect(c.seqs()).toEqual(range(1, 4));
  });

  it("stops for good when membership ended while disconnected, and shows nothing newer", async () => {
    const { owner, people, groupId } = await setup(2);
    const c = client(people[1]!, groupId);
    await has(c, 2);
    await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [groupId, people[1]!.id]);
    c.cut();
    await post(owner, groupId, "after removal");
    await vi.waitFor(() => expect(c.ends).toEqual(["access"]), { timeout: 30_000 });
    expect(c.seqs()).toEqual(["1", "2"]);
  });

  it("stops for good when the session ended while disconnected", async () => {
    const { owner, groupId } = await setup();
    const c = client(owner, groupId);
    await has(c, 1);
    await db.pool.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1", [owner.id]);
    c.cut();
    await vi.waitFor(() => expect(c.ends).toEqual(["session"]), { timeout: 30_000 });
  });
});

describe("cursors", () => {
  it("replays everything after an old cursor, and the browser's Last-Event-ID wins over an older one in the URL", async () => {
    const { owner, groupId } = await setup();
    for (let i = 0; i < 9; i++) await post(owner, groupId, `m${i}`);
    for (const [header, query, from] of [["4", "", 5], [undefined, "?after=4", 5], ["7", "?after=2", 8], [undefined, "?after=0", 1]] as const) {
      const stream = await openStream(base, owner, groupId, header, query);
      await stream.until(() => stream.seqs().includes(10));
      stream.close();
      expect(stream.seqs()).toEqual(range(from, 10).map(Number));
    }
  });

  it("pages from an old cursor without gaps or repeats, with events arriving between pages", async () => {
    const { owner, groupId } = await setup();
    for (let i = 0; i < 6; i++) await post(owner, groupId, `m${i}`);
    const seen: string[] = [];
    let cursor = "2";
    for (let page = 0; page < 10; page++) {
      const body = (await call(app, owner, "GET", `/v1/groups/${groupId}/events?after=${cursor}&limit=2`)).json();
      seen.push(...body.events.map((e: ChatEvent) => e.seq));
      cursor = body.cursor;
      if (page === 1) await card(owner, groupId, "between-pages");
    }
    expect(seen).toEqual(range(3, 8));
    expect(cursor).toBe("8");
  });

  it("answers a cursor beyond the end with an empty page that keeps the cursor", async () => {
    const { owner, groupId } = await setup();
    const body = (await call(app, owner, "GET", `/v1/groups/${groupId}/events?after=999999999999999999`)).json();
    expect(body).toEqual({ events: [], cursor: "999999999999999999" });
  });

  it("refuses a cursor that is not a sequence number", async () => {
    const { owner, groupId } = await setup();
    for (const bad of ["-1", "1.5", "abc", "01", "1".repeat(20)]) {
      const stream = await call(app, owner, "GET", `/v1/groups/${groupId}/events`, undefined, { accept: "text/event-stream", "last-event-id": bad });
      expect([bad, stream.statusCode, stream.json().error.code]).toEqual([bad, 400, "CURSOR_INVALID"]);
      const page = await call(app, owner, "GET", `/v1/groups/${groupId}/events?after=${bad}`);
      expect([bad, page.statusCode, page.json().error.code]).toEqual([bad, 400, "REQUEST_INVALID"]);
    }
  });
});

describe("no duplicates", () => {
  it("stores a message once however often its request is repeated", async () => {
    const { owner, groupId } = await setup();
    const key = randomUUID();
    const together = await Promise.all(Array.from({ length: 8 }, () => post(owner, groupId, "once", key)));
    expect(together.filter((r) => r.statusCode === 200).length).toBeGreaterThanOrEqual(1);
    for (const r of together) expect([200, 409]).toContain(r.statusCode);
    const retry = await post(owner, groupId, "once", key);
    expect(retry.statusCode).toBe(200);
    const changed = await post(owner, groupId, "something else", key);
    expect(changed.json().error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect((await stored(owner, groupId)).filter((e) => e.kind === "MESSAGE").map((e) => e.id)).toEqual([retry.json().id]);
  });

  it("stores a message once when the server died before recording the response", async () => {
    const { owner, groupId } = await setup();
    const key = randomUUID();
    expect((await post(owner, groupId, "once", key)).statusCode).toBe(200);
    await db.pool.query("UPDATE api_idempotency SET state = 'IN_PROGRESS', response = NULL WHERE key = $1", [key]);
    expect((await post(owner, groupId, "once", key)).json().error.code).toBe("IDEMPOTENCY_IN_PROGRESS");
    await db.pool.query("DELETE FROM api_idempotency WHERE key = $1", [key]);
    expect((await post(owner, groupId, "once", key)).statusCode).toBe(200);
    expect((await stored(owner, groupId)).filter((e) => e.kind === "MESSAGE")).toHaveLength(1);
  });

  it("stores a financial card once per key, also under concurrent appends, and refuses a changed one", async () => {
    const { owner, groupId } = await setup();
    const [first, ...rest] = await Promise.all(Array.from({ length: 8 }, () => card(owner, groupId, "execution-1:SUBMITTED")));
    for (const other of rest) expect(other).toEqual(first);
    await expect(card(owner, groupId, "execution-1:SUBMITTED", "CONFIRMED")).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    expect((await stored(owner, groupId)).map((e) => e.seq)).toEqual(["1", "2"]);
    await post(owner, groupId, "next");
    expect((await stored(owner, groupId)).map((e) => e.seq)).toEqual(["1", "2", "3"]);
  });
});

describe("a crash between saving a change and writing its card", () => {
  it("still ends up with the confirmation card after the member retries", async () => {
    const hub = createEventHub(db.pool);
    const real = conversationPort(db.pool, hub);
    let failing = false;
    const faulty = await testServer(db.pool, {
      ports: {
        conversation: {
          ...real,
          async appendEvent(userId, groupId, input) {
            if (failing && input.kind === "PREFERENCES_CONFIRMED") { failing = false; throw new Error("process died"); }
            return real.appendEvent(userId, groupId, input);
          },
        },
      },
    });
    const { owner, groupId } = await setup();
    const url = `/v1/groups/${groupId}/preferences`;
    await post(owner, groupId, "income");
    const revision = (await call(faulty, owner, "POST", url, {})).json().preference.revision as number;
    failing = true;
    expect((await call(faulty, owner, "POST", `${url}/confirm`, { revision })).statusCode).toBe(500);
    // The member reloads and confirms again.
    await call(faulty, owner, "POST", `${url}/confirm`, { revision });
    const preference = (await call(faulty, owner, "GET", url)).json().preference;
    const kinds = (await stored(owner, groupId)).map((e) => e.kind);
    await faulty.close();
    await hub.close();
    expect(preference.status).toBe("CONFIRMED");
    expect(kinds.filter((k) => k === "PREFERENCES_CONFIRMED")).toHaveLength(1);
  });
});
