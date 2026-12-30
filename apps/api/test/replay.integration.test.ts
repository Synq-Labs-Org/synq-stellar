/** A replayed answer is given only to whoever may still have it. */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, createActor, createDatabase, testIdentity, testServer, type Actor } from "./support.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
let app: FastifyInstance;
beforeAll(async () => {
  db = await createDatabase();
  const identity = {
    ...testIdentity(db.pool),
    challenge: async () => ({ challengeId: randomUUID(), publicKey: { challenge: randomUUID() }, expiresAt: new Date(Date.now() + 60_000).toISOString() }) as never,
  };
  app = await testServer(db.pool, { ports: { identity } });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

const post = (actor: Actor | null, url: string, body: unknown, key: string) => call(app, actor, "POST", url, body, { "idempotency-key": key });

describe("replayed answers", () => {
  it("never hands one person's challenge to another on the same address", async () => {
    const key = randomUUID();
    const first = await post(null, "/v1/auth/challenge", { purpose: "LOGIN" }, key);
    expect(first.statusCode, first.body).toBe(200);
    const second = await post(null, "/v1/auth/challenge", { purpose: "LOGIN" }, key);
    expect(second.body).not.toContain(first.json().challengeId);
    expect(second.json().error.code).toBe("IDEMPOTENCY_REPLAY_UNAVAILABLE");
  });

  it("looks again at a block before repeating what an invite link showed", async () => {
    const [owner, asker] = [await createActor(db.pool, "Owner"), await createActor(db.pool, "Asker")];
    const { token } = (await post(owner, "/v1/me/invite-link", {}, randomUUID())).json();
    const key = randomUUID();
    const url = `/v1/invite-links/${token}/request`;
    const asked = await post(asker, url, {}, key);
    expect(asked.statusCode, asked.body).toBe(200);
    const again = await post(asker, url, {}, key);
    expect([again.statusCode, again.headers["idempotent-replay"]]).toEqual([200, "true"]);
    await db.pool.query("INSERT INTO blocks (blocker, blocked) VALUES ($1, $2)", [owner.id, asker.id]);
    const after = await post(asker, url, {}, key);
    expect([after.statusCode, after.json().error?.code]).toEqual([404, "RESOURCE_NOT_FOUND"]);
    expect(after.body).not.toContain("Owner");
  });
});
