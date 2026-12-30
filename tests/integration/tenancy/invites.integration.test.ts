/**
 * Group invitations, the retired group links and guessed chat IDs over HTTP: what a person who should not get in is answered, and what they learn.
 * LOCAL_UNIT: the real server and database, no chain.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call, createActor, testServer, type Actor } from "../../../apps/api/test/support.ts";
import { createDatabase } from "./database.ts";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const SECRET = "secret-5b0d77";
let db: Awaited<ReturnType<typeof createDatabase>>;
let app: Awaited<ReturnType<typeof testServer>>;
let owner: Actor, other: Actor;
let groupId: string, otherId: string;

beforeAll(async () => {
  db = await createDatabase();
  app = await testServer(db.pool);
  owner = await createActor(db.pool, `Owner ${SECRET}`);
  other = await createActor(db.pool, "Other");
  groupId = (await call(app, owner, "POST", "/v1/groups", { name: `A ${SECRET}` })).json().id as string;
  otherId = (await call(app, other, "POST", "/v1/groups", { name: "B" })).json().id as string;
  expect((await call(app, owner, "POST", `/v1/groups/${groupId}/messages`, { text: `plan ${SECRET}` })).statusCode).toBe(200);
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

/** A contact of the owner with an invitation to group A waiting. */
async function invited(): Promise<{ guest: Actor; id: string }> {
  const guest = await createActor(db.pool, "Guest");
  const { person } = (await call(app, owner, "POST", "/v1/people/requests", { personId: guest.id })).json();
  expect((await call(app, guest, "POST", `/v1/people/requests/${person.requestId}/accept`, {})).statusCode).toBe(200);
  const made = await call(app, owner, "POST", `/v1/groups/${groupId}/invitations`, { personId: guest.id });
  expect(made.statusCode).toBe(200);
  return { guest, id: made.json().invitationId };
}
const accept = (actor: Actor, id: string) => call(app, actor, "POST", `/v1/group-invitations/${id}/accept`, {});
/** One status and code, nothing of the group in the answer, and the guest still has no group. */
async function refused(guest: Actor, response: Awaited<ReturnType<typeof accept>>, status: number, code: string) {
  expect([response.statusCode, response.json().error.code]).toEqual([status, code]);
  expect(Object.keys(response.json().error).sort()).toEqual(["code", "requestId"]);
  for (const secret of [SECRET, groupId]) expect(response.body).not.toContain(secret);
  expect((await call(app, guest, "GET", "/v1/groups")).json().groups).toEqual([]);
}

describe("P03-T01 group invitations", () => {
  it("P03-T01 refuses an invitation used by another person, and leaves it unused", async () => {
    const { guest, id } = await invited();
    const stranger = await createActor(db.pool, "Stranger");
    for (const wrong of [id, randomUUID()]) await refused(stranger, await accept(stranger, wrong), 404, "RESOURCE_NOT_FOUND");
    expect((await db.pool.query("SELECT state FROM group_invitations WHERE id = $1", [id])).rows).toEqual([{ state: "PENDING" }]);
    // Control: the same invitation, for the person it names, lets them into its own group.
    expect((await accept(guest, id)).json()).toEqual({ groupId });
  });

  it("P03-T01 refuses a withdrawn invitation, the same as a guessed one", async () => {
    const { guest, id } = await invited();
    expect((await call(app, owner, "DELETE", `/v1/groups/${groupId}/invitations/${id}`)).statusCode).toBe(200);
    const bodies = new Set<string>();
    for (const invitation of [id, randomUUID(), "not-a-uuid"]) {
      const response = await accept(guest, invitation);
      await refused(guest, response, 404, "RESOURCE_NOT_FOUND");
      bodies.add(response.body.replace(/"requestId":"[^"]*"/, ""));
    }
    expect(bodies.size).toBe(1);
  });

  it("P03-T01 refuses every retired group link, an old unused one included, the same as a guessed one", async () => {
    const guest = await createActor(db.pool, "Guest");
    const token = randomBytes(32).toString("base64url");
    await db.pool.query("INSERT INTO invites (id, group_id, token_hash, created_by, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
      [randomUUID(), groupId, createHash("sha256").update(token).digest("hex"), owner.id]);
    const bodies = new Set<string>();
    for (const [link, expected] of [[token, undefined], [token, groupId], [token, otherId], [randomBytes(32).toString("base64url"), groupId]] as const) {
      const response = await call(app, guest, "POST", `/v1/invites/${link}/accept`, expected ? { expectedGroupId: expected } : {});
      await refused(guest, response, 403, "INVITE_INVALID");
      bodies.add(response.body.replace(/"requestId":"[^"]*"/, ""));
    }
    expect(bodies.size).toBe(1);
    // And no new ones are made.
    const made = await call(app, owner, "POST", `/v1/groups/${groupId}/invites`, {});
    expect([made.statusCode, made.json().error.code]).toEqual([404, "ROUTE_NOT_FOUND"]);
  });
});

describe("P03-T01 guessed chat IDs", () => {
  it("P03-T01 answers 403 alike for a real, a missing and a malformed chat, reading or writing", async () => {
    const guest = await createActor(db.pool, "Guest");
    for (const [method, path, body] of [["GET", "", undefined], ["GET", "/messages", undefined], ["GET", "/events", undefined],
      ["POST", "/messages", { text: "hi" }], ["POST", "/invites", {}], ["POST", "/invitations", { personId: randomUUID() }]] as const) {
      const bodies = new Set<string>();
      for (const id of [groupId, randomUUID(), "1", "not-a-uuid"]) {
        const response = await call(app, guest, method, `/v1/groups/${id}${path}`, body);
        await refused(guest, response, 403, "GROUP_NOT_FOUND");
        bodies.add(response.body.replace(/"requestId":"[^"]*"/, ""));
      }
      expect([method, path, bodies.size]).toEqual([method, path, 1]);
    }
    // Control: the member reads the same chat, and nothing was written by the refused calls.
    const messages = (await call(app, owner, "GET", `/v1/groups/${groupId}/messages`)).json().events as { payload: { text: string } }[];
    expect(messages.map((m) => m.payload.text)).toEqual([`plan ${SECRET}`]);
  });
});
