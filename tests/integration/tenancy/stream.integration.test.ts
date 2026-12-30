/** The event stream: who may open one, what an open one delivers, and what happens when access ends under it. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call, createSession, type Actor } from "../../../apps/api/test/support.ts";
import { openStream } from "./client.ts";
import { CANARY, createWorld, type World } from "./world.ts";

// Generous, so that a busy machine does not turn into a failure.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World;
// Long enough that nothing here is settled by the periodic recheck unless a test waits for it.
beforeAll(async () => { w = await createWorld({ heartbeatMs: 8000, pollMs: 100 }); });
afterAll(async () => { await w.close(); });

const post = async (actor: Actor, groupId: string, text: string) =>
  expect((await call(w.app, actor, "POST", `/v1/groups/${groupId}/messages`, { text })).statusCode).toBe(200);
/** A new member of group A with their own session. */
async function member() {
  const actor = await w.person("Frank");
  await w.join(w.groupId, actor);
  return actor;
}

describe("opening a stream", () => {
  it.each(["mallory", "carol", "dave"] as const)("refuses %s the same way for a real, missing and malformed group", async (who) => {
    const answers = new Set<string>();
    for (const id of [w.groupId, randomUUID(), "not-a-uuid"]) {
      for (const cursor of [undefined, "0", "3", "999999999999999999", "-1"]) {
        const stream = await openStream(w.base, w[who], id, cursor);
        await stream.until(() => false);
        answers.add(`${stream.status} ${stream.type} ${stream.text().replace(/"requestId":"[^"]*"/, "")}`);
      }
    }
    expect([...answers]).toEqual(['403 application/json; charset=utf-8 {"error":{"code":"GROUP_NOT_FOUND",}}']);
  });

  it("refuses no session and an expired one", async () => {
    const expired = { id: w.alice.id, token: (await createSession(w.pool, w.alice.id, -1000)).token };
    for (const actor of [null, expired]) {
      const stream = await openStream(w.base, actor, w.groupId, "0");
      await stream.until(() => false);
      expect([stream.status, stream.text().includes("UNAUTHENTICATED"), stream.seqs()]).toEqual([401, true, []]);
    }
  });

  it("carries only the caller's own group, whatever cursor is given", async () => {
    const stream = await openStream(w.base, w.carol, w.groupB, "0");
    await post(w.alice, w.groupId, `for A only ${CANARY}`);
    await post(w.carol, w.groupB, "for B");
    await stream.until(() => stream.text().includes("for B"));
    stream.close();
    expect(stream.text()).toContain("for B");
    for (const secret of w.secrets) expect(stream.text()).not.toContain(secret);
  });
});

describe("access that ends while the stream is open", () => {
  it("delivers nothing written after the member is removed", async () => {
    const actor = await member();
    const stream = await openStream(w.base, actor, w.groupId);
    await stream.until(() => stream.seqs().length > 0);
    await w.pool.query("UPDATE memberships SET status = 'LEFT' WHERE user_id = $1", [actor.id]);
    await post(w.alice, w.groupId, "written after removal");
    await stream.until(() => stream.text().includes("event: end"));
    expect(stream.text()).not.toContain("written after removal");
    expect(stream.text()).toContain('data: {"code":"GROUP_NOT_FOUND"}');
  });

  it("delivers nothing written after the session expires", async () => {
    const actor = await member();
    const short = { id: actor.id, token: (await createSession(w.pool, actor.id, 5000)).token };
    const stream = await openStream(w.base, short, w.groupId);
    await stream.until(() => stream.seqs().length > 0);
    await new Promise((resolve) => setTimeout(resolve, 5500));
    await post(w.alice, w.groupId, "written after expiry");
    await stream.until(() => stream.text().includes("event: end"));
    expect(stream.text()).not.toContain("written after expiry");
    expect(stream.text()).toContain('data: {"code":"SESSION_EXPIRED"}');
  });

  it("delivers nothing written after the member signs out", async () => {
    const actor = await member();
    const stream = await openStream(w.base, actor, w.groupId);
    await stream.until(() => stream.seqs().length > 0);
    expect((await call(w.app, actor, "POST", "/v1/auth/logout", {})).statusCode).toBe(200);
    await post(w.alice, w.groupId, "written after sign-out");
    await stream.until(() => stream.text().includes("event: end"));
    stream.close();
    // Compared as a boolean, so a failure does not print the whole stream.
    expect(stream.text().includes("written after sign-out")).toBe(false);
  });
});
