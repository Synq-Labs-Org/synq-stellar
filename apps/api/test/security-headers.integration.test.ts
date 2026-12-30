/** API companion security headers are present on normal answers, refusals, errors, malformed URLs, and SSE streams. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, createActor, createDatabase, testServer, type Actor } from "./support.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
let app: Awaited<ReturnType<typeof testServer>>;
let alice: Actor;

beforeAll(async () => {
  db = await createDatabase();
  app = await testServer(db.pool);
  alice = await createActor(db.pool, "Alice");
});

afterAll(async () => {
  await app.close();
  await db.drop();
});

const expected = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cache-control": "no-store",
};

describe("API security headers", () => {
  it("sends all companion headers on normal answers, refusals, unknown routes, malformed URLs and origin refusals", async () => {
    const answers = [
      await call(app, alice, "GET", "/v1/me"),
      await call(app, null, "GET", "/v1/me"),
      await call(app, null, "GET", "/healthz"),
      await call(app, alice, "GET", "/v1/nothing"),
      await call(app, alice, "GET", "/v1/%E0%A4%A"),
      await call(app, alice, "POST", "/v1/groups", { name: "x" }, { origin: "https://elsewhere.invalid" }),
    ];
    for (const answer of answers) {
      for (const [header, value] of Object.entries(expected)) {
        expect(answer.headers[header], `${answer.statusCode} ${header}`).toBe(value);
      }
      const permissions = String(answer.headers["permissions-policy"] ?? "");
      expect(permissions).toContain("publickey-credentials-get=(self)");
      expect(permissions).toContain("publickey-credentials-create=(self)");
      expect(permissions).toContain("camera=()");
    }
  });

  it("sends all companion headers on the SSE event stream", async () => {
    const group = (await call(app, alice, "POST", "/v1/groups", { name: "Headers" })).json().id as string;
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as { port: number };
    const stop = new AbortController();
    const stream = await fetch(`http://127.0.0.1:${port}/v1/groups/${group}/events`, {
      headers: { cookie: `sync_session=${alice.token}`, accept: "text/event-stream" },
      signal: stop.signal,
    });
    for (const [header, value] of Object.entries(expected)) {
      expect(stream.headers.get(header), header).toBe(value);
    }
    const permissions = stream.headers.get("permissions-policy") ?? "";
    expect(permissions).toContain("publickey-credentials-get=(self)");
    expect(permissions).toContain("publickey-credentials-create=(self)");
    stop.abort();
  });
});
