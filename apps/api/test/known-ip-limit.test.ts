/** LOCAL_UNIT / Postgres integration for the roomier known-session address bucket. */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";
import { call, createActor, createDatabase, ORIGIN, testServer, type Actor } from "./support.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
const apps: FastifyInstance[] = [];
const track = (app: FastifyInstance) => { apps.push(app); return app; };

beforeAll(async () => { db = await createDatabase(); }, 60_000);
afterAll(async () => {
  for (const app of apps) await app.close();
  await db.drop();
}, 60_000);

const warm = async (app: FastifyInstance, actor: Actor) => {
  expect((await call(app, actor, "GET", "/v1/auth/session")).statusCode).toBe(200);
};
const post = (app: FastifyInstance) => async (actor: Actor, url: string, body: object) => {
  const response = await call(app, actor, "POST", url, body);
  expect([url, response.statusCode]).toEqual([url, 200]);
  return response.json();
};

describe("known-session address bucket", () => {
  it("lets 8 people behind one address open a group at the same time with zero refusals", async () => {
    const app = track(await testServer(db.pool, { registrationsPerIpPerDay: 100 }));
    const people = await Promise.all(Array.from({ length: 8 }, (_, i) => createActor(db.pool, `Venue${i}`)));
    const groupId = (await post(app)(people[0]!, "/v1/groups", { name: "Venue group" })).id as string;
    for (const member of people.slice(1)) {
      await joinGroupAsContact(post(app), people[0]!, { actor: member, userId: member.id }, groupId);
    }
    // Every person has already signed in and had their session verified once.
    await Promise.all(people.map((person) => warm(app, person)));

    // Each person opens the app + group simultaneously (16+ session reads each = >128 total requests,
    // which would exceed today's shared 120-request `ip` bucket).
    const openPaths = [
      "/v1/auth/session",
      "/v1/groups",
      "/v1/me",
      "/v1/capabilities",
      "/v1/people",
      "/v1/payments/notices",
      `/v1/groups/${groupId}`,
      `/v1/groups/${groupId}/messages`,
      `/v1/groups/${groupId}/asset-vault`,
      `/v1/groups/${groupId}/vault`,
      `/v1/groups/${groupId}/vault/shares`,
      `/v1/groups/${groupId}/strategies`,
      `/v1/groups/${groupId}/proposal`,
      `/v1/groups/${groupId}/mandates`,
      `/v1/groups/${groupId}/redemptions`,
      `/v1/groups/${groupId}/events`,
      `/v1/groups/${groupId}/preferences`,
      `/v1/groups/${groupId}/recurring-buys`,
      `/v1/groups/${groupId}/agent/runs`,
      "/v1/wallets",
    ];
    const results = await Promise.all(
      people.flatMap((person) => openPaths.map((path) => call(app, person, "GET", path))),
    );
    const refused = results.filter((r) => r.statusCode === 429);
    expect(refused, `got ${refused.length} 429 responses out of ${results.length}`).toHaveLength(0);
    expect(results.length).toBeGreaterThan(120);
  }, 60_000);

  it("gives one person with 50 made-up cookies no more than today's ip limit", async () => {
    const app = track(await testServer(db.pool, {
      rateLimits: { ip: { capacity: 120, refillPerSecond: 0.001 }, knownIp: { capacity: 480, refillPerSecond: 0.001 } },
    }));
    const cookies = Array.from({ length: 50 }, () => `sync_session=${randomUUID().replaceAll("-", "")}`);
    const statuses: number[] = [];
    for (let i = 0; i < 140; i++) {
      const response = await app.inject({ method: "GET", url: "/v1/me", headers: { cookie: cookies[i % cookies.length]! } });
      statuses.push(response.statusCode);
    }
    expect(statuses.filter((s) => s === 401)).toHaveLength(120);
    expect(statuses.filter((s) => s === 429)).toHaveLength(20);
  }, 60_000);

  it("removes the roomier bucket immediately on sign-out, logout-everywhere and endSession", async () => {
    const tightIp = { capacity: 2, refillPerSecond: 0.001 };
    const roomyKnown = { capacity: 50, refillPerSecond: 0.001 };

    // 1. authLogout
    {
      const app = track(await testServer(db.pool, { rateLimits: { ip: tightIp, knownIp: roomyKnown } }));
      const actor = await createActor(db.pool, "OutOne");
      await warm(app, actor);
      for (let i = 0; i < 4; i++) expect((await call(app, actor, "GET", "/v1/me")).statusCode).toBe(200);
      expect((await call(app, actor, "POST", "/v1/auth/logout", {})).statusCode).toBe(200);
      const after = [
        (await call(app, actor, "GET", "/v1/me")).statusCode,
        (await call(app, actor, "GET", "/v1/me")).statusCode,
        (await call(app, actor, "GET", "/v1/me")).statusCode,
      ];
      expect(after).toEqual([401, 401, 429]);
    }

    // 2. logoutEverywhere (requires loginMethods port; mock + DB revocation check)
    {
      const revoked = new Set<string>();
      const app = track(await testServer(db.pool, {
        rateLimits: { ip: tightIp, knownIp: roomyKnown },
        ports: {
          identity: {
            challenge: async () => { throw new Error("unused"); },
            verify: async () => { throw new Error("unused"); },
            resolveSession: async (token) => {
              if (revoked.has(token)) return null;
              return { user: { id: "00000000-0000-4000-8000-0000000000aa", displayName: "E", username: null }, expiresAt: new Date(Date.now() + 60_000) };
            },
            revokeSession: async (token) => { revoked.add(token); },
          },
          loginMethods: {
            stepUpChallenge: async () => { throw new Error("unused"); },
            stepUpVerify: async () => { throw new Error("unused"); },
            view: async () => { throw new Error("unused"); },
            remove: async () => { throw new Error("unused"); },
            sessions: async () => ({ sessions: [] }),
            endSession: async () => { revoked.add("tok-b-0000000000000000"); },
            endAllSessions: async () => { revoked.add("tok-a-0000000000000000"); revoked.add("tok-b-0000000000000000"); },
            completeProfile: async () => { throw new Error("unused"); },
          },
        },
      }));
      const a: Actor = { id: "00000000-0000-4000-8000-0000000000aa", token: "tok-a-0000000000000000" };
      const b: Actor = { id: "00000000-0000-4000-8000-0000000000aa", token: "tok-b-0000000000000000" };
      await warm(app, a);
      await warm(app, b);
      expect((await call(app, a, "POST", "/v1/auth/logout-all", {})).statusCode).toBe(200);
      const afterB = [
        (await call(app, b, "GET", "/v1/me")).statusCode,
        (await call(app, b, "GET", "/v1/me")).statusCode,
        (await call(app, b, "GET", "/v1/me")).statusCode,
      ];
      expect(afterB).toEqual([401, 401, 429]);
    }

    // 3. Out-of-band DB revocation loses `known` on first check and charges `ip`
    {
      const app = track(await testServer(db.pool, { rateLimits: { ip: { capacity: 1, refillPerSecond: 0.001 }, knownIp: roomyKnown } }));
      const actor = await createActor(db.pool, "Revoked");
      await warm(app, actor);
      expect((await call(app, actor, "GET", "/v1/me")).statusCode).toBe(200);
      await db.pool.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1", [actor.id]);
      expect((await call(app, actor, "GET", "/v1/me")).statusCode).toBe(401);
      expect((await call(app, actor, "GET", "/v1/me")).statusCode).toBe(429);
    }
  }, 60_000);

  it("never lets a known session loosen non-session, sign-in, username, search, or 404 limits, and still bounds knownIp", async () => {
    const app = track(await testServer(db.pool, {
      rateLimits: {
        ip: { capacity: 2, refillPerSecond: 0.001 },
        knownIp: { capacity: 4, refillPerSecond: 0.001 },
        anonymous: { capacity: 2, refillPerSecond: 0.001 },
        names: { capacity: 2, refillPerSecond: 0.001 },
        search: { capacity: 2, refillPerSecond: 0.001 },
      },
    }));
    const actor = await createActor(db.pool, "Bounded");
    await warm(app, actor);

    // Search limit still holds per user even with a known session.
    expect((await call(app, actor, "GET", "/v1/people/find?username=nobody_here")).statusCode).toBe(404);
    expect((await call(app, actor, "GET", "/v1/people/find?username=nobody_here")).statusCode).toBe(404);
    expect((await call(app, actor, "GET", "/v1/people/find?username=nobody_here")).statusCode).toBe(429);

    // KnownIp itself still bounds one address (already spent 3 above on /v1/people/find, 1 left).
    expect((await call(app, actor, "GET", "/v1/me")).statusCode).toBe(200);
    const blocked = await call(app, actor, "GET", "/v1/me");
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);

    // Separate app for anonymous / username / 404 routes so `ip` starts fresh.
    const other = track(await testServer(db.pool, {
      rateLimits: {
        ip: { capacity: 2, refillPerSecond: 0.001 },
        knownIp: { capacity: 100, refillPerSecond: 0.001 },
        anonymous: { capacity: 100, refillPerSecond: 0.001 },
        names: { capacity: 100, refillPerSecond: 0.001 },
      },
    }));
    const signed = await createActor(db.pool, "NoEscape");
    await warm(other, signed);
    // Unmatched 404 and anonymous sign-in route still hit `ip` (capacity 2), never `knownIp` (100).
    const cookie = `sync_session=${signed.token}`;
    expect((await other.inject({ method: "GET", url: "/v1/does-not-exist", headers: { cookie, origin: ORIGIN } })).statusCode).toBe(404);
    expect((await other.inject({ method: "GET", url: "/v1/auth/options", headers: { cookie, origin: ORIGIN } })).statusCode).toBe(200);
    expect((await other.inject({ method: "GET", url: "/v1/usernames/checkname", headers: { cookie, origin: ORIGIN } })).statusCode).toBe(429);
  }, 60_000);
});
