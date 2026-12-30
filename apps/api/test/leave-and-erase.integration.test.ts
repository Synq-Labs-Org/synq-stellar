import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { joinGroup } from "../../../packages/conversation/src/groups.ts";
import { standingPort } from "../src/adapters/standing.ts";
import { call, cookieOf, createActor, createDatabase, createSession, testServer, type Actor } from "./support.ts";

/** What the ledger would answer. Everything else about these routes is real. */
const ledger = vi.hoisted(() => ({
  shares: new Map<string, bigint>(), locked: new Map<string, bigint>(), rules: new Map<string, string[]>(), down: false,
}));
vi.mock("../src/chain-reads.ts", () => ({
  readShares: async (_client: unknown, vault: string, member: string, fn = "shares") => {
    if (ledger.down) throw new Error("rpc down");
    return (fn === "shares" ? ledger.shares : ledger.locked).get(`${vault}:${member}`) ?? 0n;
  },
}));
vi.mock("@sync-stellar/ledger", async (original) => ({
  ...(await original<typeof import("@sync-stellar/ledger")>()),
  readActive: async (_client: unknown, mandate: string) => {
    if (ledger.down) throw new Error("rpc down");
    const members = ledger.rules.get(mandate);
    return members ? { params: { members } } : null;
  },
}));

let db: Awaited<ReturnType<typeof createDatabase>>;
let app: FastifyInstance;
let base: string;

beforeAll(async () => {
  db = await createDatabase();
  app = await testServer(db.pool, { stream: { heartbeatMs: 2000, pollMs: 50 }, ports: { standing: standingPort({} as ChainClient) } });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(async () => {
  // The test's own client keeps spare sockets open after it abandons a stream; closing would wait on them.
  app.server.closeAllConnections();
  await app.close();
  await db.drop();
});
beforeEach(() => { ledger.down = false; });

const account = () => `C${randomBytes(20).toString("hex").toUpperCase()}`;
const person = (name: string) => createActor(db.pool, name, account());
const accountOf = async (a: Actor): Promise<string> => (await db.pool.query("SELECT smart_account FROM users WHERE id = $1", [a.id])).rows[0].smart_account;

async function join(actor: Actor, groupId: string): Promise<void> {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await joinGroup(client, actor.id, groupId);
    await client.query("COMMIT");
  } finally {
    client.release();
  }
}

async function group(...others: Actor[]) {
  const ann = await person("Ann");
  const id = (await call(app, ann, "POST", "/v1/groups", { name: "Flat" })).json().id as string;
  for (const other of others) await join(other, id);
  return { ann, id };
}

/** Records a vault for the group, and answers its address and mandate. */
async function vaultFor(groupId: string) {
  const [vault, mandate] = [account(), account()];
  await db.pool.query("UPDATE groups SET vault = $2, mandate = $3 WHERE id = $1", [groupId, vault, mandate]);
  return { vault, mandate };
}

const leave = (actor: Actor, id: string) => call(app, actor, "POST", `/v1/groups/${id}/leave`, {});
const remove = (actor: Actor, id: string, target: Actor) => call(app, actor, "DELETE", `/v1/groups/${id}/members/${target.id}`);
const say = async (actor: Actor, id: string, text: string, key = randomUUID()) => {
  const sent = await call(app, actor, "POST", `/v1/groups/${id}/messages`, { text }, { "idempotency-key": key });
  expect(sent.statusCode).toBe(200);
  return sent.json() as { id: string; seq: string };
};
const erase = (actor: Actor, id: string, messageId: string) => call(app, actor, "DELETE", `/v1/groups/${id}/messages/${messageId}`);
const texts = async (actor: Actor, id: string): Promise<string[]> =>
  (await call(app, actor, "GET", `/v1/groups/${id}/messages`)).json().events.map((e: { payload: { text: string } }) => e.payload.text);
const status = async (id: string, actor: Actor) =>
  (await db.pool.query("SELECT status, role FROM memberships WHERE group_id = $1 AND user_id = $2", [id, actor.id])).rows[0];
const shown = (r: { statusCode: number; body: string }) => `${r.statusCode} ${r.body.replace(/"requestId":"[^"]*"/, "")}`;

async function open(actor: Actor, path: string, lastEventId?: string) {
  const controller = new AbortController();
  const response = await fetch(`${base}${path}`, {
    signal: controller.signal,
    headers: { accept: "text/event-stream", cookie: cookieOf(actor), ...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }) },
  });
  expect(response.status).toBe(200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  let ended = false;
  /** Reads until the predicate holds or the server ends the stream. */
  async function until(done: () => boolean): Promise<void> {
    while (!done() && !ended) {
      const chunk = await reader.read();
      if (chunk.done) ended = true;
      else text += chunk.value;
    }
  }
  return { until, text: () => text, ended: () => ended, close: () => controller.abort() };
}

/** An approval of this member's, sent or about to be, as the sponsor route records it. */
async function signature(actor: Actor, groupId: string, kind: string, state: string): Promise<void> {
  const id = randomUUID();
  await db.pool.query("INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, expires_at) VALUES ($1, $2, 'OPERATION', $3, 'o', 'r', now())",
    [id, randomBytes(32), actor.id]);
  await db.pool.query("INSERT INTO operations (id, user_id, group_id, kind, approval) VALUES ($1, $2, $3, $4, '{}')", [id, actor.id, groupId, kind]);
  await db.pool.query("INSERT INTO executions (id, action_key, group_id, kind, state, expected) VALUES ($1, $2, $3, $4, $5, '{}')",
    [randomUUID(), `sponsor:${actor.id}:${id}`, groupId, kind, state]);
}

describe("leaving a group", () => {
  it("stops an open stream at once, and nothing of the group's reaches the person afterwards", async () => {
    const bob = await person("Bob");
    const { ann, id } = await group(bob);
    await say(ann, id, "before-secret");
    const stream = await open(bob, `/v1/groups/${id}/events`);
    await stream.until(() => stream.text().includes("before-secret"));
    // From a second device.
    const elsewhere = { id: bob.id, token: (await createSession(db.pool, bob.id)).token };
    expect((await leave(elsewhere, id)).json()).toEqual({ left: true, open: [], rulesNameYou: null });
    await say(ann, id, "after-secret");
    await stream.until(() => false);
    expect(stream.text()).toContain("GROUP_NOT_FOUND");
    expect(stream.text()).not.toContain("after-secret");

    const missing = shown(await call(app, bob, "GET", `/v1/groups/${randomUUID()}`));
    for (const path of ["", "/events", "/messages"]) {
      expect(shown(await call(app, bob, "GET", `/v1/groups/${id}${path}`))).toBe(missing);
    }
    expect((await call(app, bob, "GET", "/v1/groups")).body).not.toContain("secret");
    expect(await texts(ann, id)).toEqual(["before-secret", "Bob left.", "after-secret"]);
    // The line is not the newest thing anybody wrote.
    expect((await call(app, ann, "GET", "/v1/groups")).json().groups[0].lastMessage.text).toBe("after-secret");
  });

  it("answers a stranger, a second leave and a group that does not exist alike", async () => {
    const bob = await person("Bob");
    const eve = await person("Eve");
    const { id } = await group(bob);
    const key = { "idempotency-key": randomUUID() };
    const first = await call(app, bob, "POST", `/v1/groups/${id}/leave`, {}, key);
    // The same request repeated is answered as it was; a new one is not.
    expect((await call(app, bob, "POST", `/v1/groups/${id}/leave`, {}, key)).body).toBe(first.body);
    const answers = [await leave(bob, id), await leave(eve, id), await leave(eve, randomUUID()), await leave(eve, "nonsense")];
    expect(new Set(answers.map(shown)).size).toBe(1);
    expect(answers[0]!.json().error.code).toBe("GROUP_NOT_FOUND");
  });

  it("passes the maker's part on, lets the last member leave, and lets a leaver be invited back", async () => {
    const bob = await person("Bob");
    const { ann, id } = await group(bob);
    await db.pool.query("INSERT INTO group_invitations (id, group_id, inviter, invitee, state) VALUES ($1, $2, $3, $4, 'PENDING')",
      [randomUUID(), id, ann.id, (await person("Cat")).id]);
    expect((await leave(ann, id)).json().left).toBe(true);
    expect(await status(id, bob)).toEqual({ status: "ACTIVE", role: "CREATOR" });
    expect((await db.pool.query("SELECT state FROM group_invitations WHERE group_id = $1", [id])).rows).toEqual([{ state: "WITHDRAWN" }]);
    await join(ann, id);
    expect(await status(id, ann)).toEqual({ status: "ACTIVE", role: "MEMBER" });
    expect((await leave(ann, id)).json().left).toBe(true);
    expect((await leave(bob, id)).json().left).toBe(true);
  });

  it("refuses while anything is held, waiting or on its way, and lets the person go once it is all out", async () => {
    const bob = await person("Bob");
    const { id } = await group(bob);
    const { vault } = await vaultFor(id);
    const key = `${vault}:${await accountOf(bob)}`;
    ledger.shares.set(key, 5n);
    ledger.locked.set(key, 2n);
    expect((await leave(bob, id)).json()).toEqual({ left: false, open: ["SHARES", "WITHDRAWAL"], rulesNameYou: null });
    ledger.shares.set(key, 0n);
    ledger.locked.set(key, 0n);
    await signature(bob, id, "DEPOSIT", "UNKNOWN");
    await signature(bob, id, "MANDATE_APPROVAL", "SUBMITTED");
    expect((await leave(bob, id)).json().open).toEqual(["DEPOSIT", "SIGNATURE"]);
    expect(await status(id, bob)).toMatchObject({ status: "ACTIVE" });
    await db.pool.query("UPDATE executions SET state = 'FAILED' WHERE group_id = $1", [id]);
    expect((await leave(bob, id)).json().left).toBe(true);
  });

  it("changes nothing when the ledger cannot be read", async () => {
    const bob = await person("Bob");
    const { ann, id } = await group(bob);
    await vaultFor(id);
    ledger.down = true;
    const refused = await leave(bob, id);
    expect(refused.json().error.code).toBe("READ_UNAVAILABLE");
    expect(await status(id, bob)).toMatchObject({ status: "ACTIVE" });
    expect(await texts(ann, id)).toEqual([]);
  });

  it("counts a deposit from another chain while it can still arrive, and not one nothing was sent for", async () => {
    const bob = await person("Bob");
    const { id } = await group(bob);
    const intent = (state: string, expires: string, progress: object) => db.pool.query(
      `INSERT INTO deposit_intents (id, group_id, user_id, route, expected_atoms, min_shares, mandate_hash, state, body, expires_at)
       VALUES ($1, $2, $3, 'CCTP', 1, 1, $1, $4, $5, now() + $6::interval)`,
      [randomBytes(32).toString("hex"), id, bob.id, state, JSON.stringify({ progress }), expires]);
    await intent("READY", "-1 hour", { burnIssuedAt: "then" });
    await intent("READY", "1 hour", { burnIssuedAt: "now" });
    expect((await leave(bob, id)).json().open).toEqual(["DEPOSIT"]);
    await db.pool.query("UPDATE deposit_intents SET expires_at = now() - interval '1 minute' WHERE group_id = $1", [id]);
    expect((await leave(bob, id)).json().left).toBe(true);
  });

  it("allows a person the signed rules still name, and says so to them and to the group", async () => {
    const bob = await person("Bob");
    const { ann, id } = await group(bob);
    const { mandate } = await vaultFor(id);
    ledger.rules.set(mandate, [await accountOf(ann), await accountOf(bob)]);
    const check = () => call(app, bob, "GET", `/v1/groups/${id}/leave`);
    expect((await check()).json()).toEqual({ open: [], rulesNameYou: "IN_FORCE" });
    expect(await status(id, bob)).toMatchObject({ status: "ACTIVE" });
    expect((await leave(bob, id)).json()).toEqual({ left: true, open: [], rulesNameYou: "IN_FORCE" });
    expect((await texts(ann, id)).at(-1)).toBe("Bob left. The group's rules still name Bob, so the others need new rules.");
    expect((await check()).json().error.code).toBe("GROUP_NOT_FOUND");
  });

  it("says before and after that a set-up group cannot start its first rules without a founder who leaves", async () => {
    const bob = await person("Bob");
    const { ann, id } = await group(bob);
    const { vault, mandate } = await vaultFor(id);
    await db.pool.query("INSERT INTO group_contracts (group_id, founders, asset, mandate, authority, vault) VALUES ($1, $2, 'A', $3, $4, $5)",
      [id, [await accountOf(ann), await accountOf(bob)], mandate, account(), vault]);
    expect((await call(app, bob, "GET", `/v1/groups/${id}/leave`)).json()).toEqual({ open: [], rulesNameYou: "FIRST" });
    expect((await leave(bob, id)).json()).toEqual({ left: true, open: [], rulesNameYou: "FIRST" });
    expect((await texts(ann, id)).at(-1)).toBe("Bob left. This group can no longer start its rules without Bob, so the others can make a new group.");
  });

  it("starts no money towards the group for somebody who has left, and never stands in the way of taking it out", async () => {
    const bob = await person("Bob");
    const { id } = await group(bob);
    await leave(bob, id);
    await expect(signature(bob, id, "DEPOSIT", "SIGNED_PERSISTED")).rejects.toThrow("left the group");
    await signature(bob, id, "REDEEM_REQUEST", "SIGNED_PERSISTED");
    await signature(bob, id, "PAUSE", "SIGNED_PERSISTED");
  });

  it("serves two devices and two members leaving at the same moment", async () => {
    const [bob, cat] = [await person("Bob"), await person("Cat")];
    const { ann, id } = await group(bob, cat);
    const answers = await Promise.all([leave(bob, id), leave(bob, id), leave(cat, id), say(ann, id, "meanwhile")]);
    const [one, two, other] = answers as unknown as [Awaited<ReturnType<typeof leave>>, Awaited<ReturnType<typeof leave>>, Awaited<ReturnType<typeof leave>>];
    expect([one.statusCode, two.statusCode].sort()).toEqual([200, 403]);
    expect(other.json().left).toBe(true);
    expect((await texts(ann, id)).filter((t) => t.endsWith("left.")).sort()).toEqual(["Bob left.", "Cat left."]);
  });
});

describe("removing a member", () => {
  it("is the maker's alone before there is a vault", async () => {
    const [bob, cat] = [await person("Bob"), await person("Cat")];
    const { ann, id } = await group(bob, cat);
    expect((await remove(bob, id, cat)).json()).toEqual({ removed: false, why: ["ONLY_MAKER"] });
    expect((await remove(ann, id, ann)).json().error.code).toBe("REQUEST_INVALID");
    expect((await remove(ann, id, await person("Eve"))).json().error.code).toBe("RESOURCE_NOT_FOUND");
    expect((await remove(ann, id, bob)).json()).toEqual({ removed: true, why: [] });
    expect((await remove(ann, id, bob)).statusCode).toBe(404);
    expect(await texts(ann, id)).toEqual(["Ann removed Bob."]);
    expect((await call(app, bob, "GET", `/v1/groups/${id}`)).json().error.code).toBe("GROUP_NOT_FOUND");
  });

  it("with a vault, takes only somebody the rules no longer name and who holds nothing, and only by someone they do name", async () => {
    const [bob, cat] = [await person("Bob"), await person("Cat")];
    const { ann, id } = await group(bob, cat);
    const { vault, mandate } = await vaultFor(id);
    ledger.rules.set(mandate, [await accountOf(ann), await accountOf(cat)]);
    expect((await remove(cat, id, ann)).json().why).toEqual(["NAMED_IN_RULES"]);
    expect((await remove(bob, id, cat)).json().why).toEqual(["NOT_IN_RULES", "NAMED_IN_RULES"]);
    ledger.shares.set(`${vault}:${await accountOf(bob)}`, 1n);
    expect((await remove(cat, id, bob)).json().why).toEqual(["HOLDS_SOMETHING"]);
    ledger.down = true;
    expect((await remove(cat, id, bob)).json().error.code).toBe("READ_UNAVAILABLE");
    ledger.down = false;
    ledger.shares.clear();
    expect((await remove(cat, id, bob)).json()).toEqual({ removed: true, why: [] });
  });
});

describe("erasing your own message", () => {
  it("takes the words for good and leaves the place, the number and the time", async () => {
    const bob = await person("Bob");
    const { ann, id } = await group(bob);
    const key = randomUUID();
    const sent = await say(bob, id, "regret-this", key);
    const erased = await erase(bob, id, sent.id);
    expect(erased.json()).toMatchObject({ id: sent.id, seq: sent.seq, payload: { text: "Message removed", erased: true } });
    expect((await erase(bob, id, sent.id)).body).toBe(erased.body);
    expect(await texts(ann, id)).toEqual(["Message removed"]);
    expect((await call(app, ann, "GET", "/v1/groups")).json().groups[0].lastMessage.text).toBe("Message removed");

    // Sent once more by a device that never heard the answer: nothing comes back and nothing is written.
    const again = await call(app, bob, "POST", `/v1/groups/${id}/messages`, { text: "regret-this" }, { "idempotency-key": key });
    expect(again.json()).toMatchObject({ seq: sent.seq, payload: { text: "Message removed" } });
    const kept = await db.pool.query(
      "SELECT payload::text AS t FROM chat_events WHERE group_id = $1 UNION ALL SELECT response::text FROM api_idempotency", [id]);
    expect(kept.rows.map((r) => r.t).join()).not.toContain("regret-this");
  });

  it("is the author's alone, including an author who has left, and answers everybody else as for nothing", async () => {
    const bob = await person("Bob");
    const eve = await person("Eve");
    const { ann, id } = await group(bob);
    const mine = await say(bob, id, "bobs-words");
    await leave(bob, id);
    const line = (await db.pool.query("SELECT id FROM chat_events WHERE group_id = $1 AND actor = 'system'", [id])).rows[0].id;
    const card = (await db.pool.query("SELECT id FROM chat_events WHERE group_id = $1 AND kind = 'MEMBER_JOINED' LIMIT 1", [id])).rows[0].id;
    const answers = [await erase(ann, id, mine.id), await erase(eve, id, mine.id), await erase(ann, id, line), await erase(ann, id, card),
      await erase(ann, id, randomUUID()), await erase(eve, randomUUID(), mine.id), await erase(ann, id, "nonsense")];
    expect(new Set(answers.map(shown)).size).toBe(1);
    expect(answers[0]!.statusCode).toBe(404);
    expect((await erase(bob, id, mine.id)).statusCode).toBe(200);
  });

  it("reaches an open stream and one that was away, without moving either's place", async () => {
    const bob = await person("Bob");
    const { ann, id } = await group(bob);
    const sent = await say(bob, id, "seen-then-gone");
    const last = await say(ann, id, "latest");
    const live = await open(ann, `/v1/groups/${id}/events`);
    await live.until(() => live.text().includes("latest"));
    await erase(bob, id, sent.id);
    await live.until(() => live.text().includes("event: erased"));
    const frame = live.text().slice(live.text().indexOf("event: erased")).split("\n\n")[0]!;
    expect(frame).not.toContain("id: ");
    expect(JSON.parse(frame.split("data: ")[1]!)).toMatchObject({ seq: sent.seq, payload: { text: "Message removed", erased: true } });
    live.close();

    const back = await open(ann, `/v1/groups/${id}/events`, last.seq);
    await back.until(() => back.text().includes("event: erased"));
    expect(back.text()).not.toContain("seen-then-gone");
    expect(back.text()).not.toMatch(/^id: /m);
    back.close();
  });

  it("works on a direct message, for its sender, and tells both people's apps", async () => {
    const [ann, bob, eve] = [await person("Ann"), await person("Bob"), await person("Eve")];
    const [a, b] = [ann.id, bob.id].sort();
    await db.pool.query("INSERT INTO contacts (a, b) VALUES ($1, $2)", [a, b]);
    const chat = randomUUID();
    await db.pool.query("INSERT INTO direct_chats (id, a, b) VALUES ($1, $2, $3)", [chat, a, b]);
    const key = randomUUID();
    const post = () => call(app, bob, "POST", `/v1/chats/${chat}/messages`, { text: "direct-secret" }, { "idempotency-key": key });
    const sent = (await post()).json() as { id: string; seq: string };
    const stream = await open(ann, "/v1/people/events");
    await stream.until(() => stream.text().includes("direct-secret"));
    // A blocked or closed chat still lets a person take their words back.
    await db.pool.query("DELETE FROM contacts WHERE a = $1 AND b = $2", [a, b]);
    const gone = (who: Actor) => call(app, who, "DELETE", `/v1/chats/${chat}/messages/${sent.id}`);
    expect(new Set([await gone(ann), await gone(eve), await call(app, eve, "DELETE", `/v1/chats/${randomUUID()}/messages/${sent.id}`)].map(shown)).size).toBe(1);
    expect((await gone(bob)).json()).toMatchObject({ seq: sent.seq, text: "Message removed", erased: true });
    await stream.until(() => stream.text().includes("Message removed"));
    stream.close();
    expect((await post()).json()).toMatchObject({ seq: sent.seq, text: "Message removed" });
    const page = await call(app, ann, "GET", `/v1/chats/${chat}/messages`);
    expect(page.body).not.toContain("direct-secret");
    expect(page.json().messages).toHaveLength(1);
    expect((await call(app, ann, "GET", "/v1/people/events")).body).not.toContain("direct-secret");
  });

  it("is the only change the database allows to a message", async () => {
    const bob = await person("Bob");
    const { id } = await group(bob);
    const sent = await say(bob, id, "held");
    const erasedAs = `'{"text":"Message removed","erased":true}'::jsonb`;
    const attempt = async (eraser: string | null, sql: string) => {
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN");
        if (eraser) await client.query("SELECT set_config('sync.eraser', $1, true)", [eraser]);
        await expect(client.query(sql)).rejects.toThrow("immutable row in chat_events");
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    };
    const update = (set: string, where = `id = '${sent.id}'`) => `UPDATE chat_events SET ${set} WHERE ${where}`;
    await attempt(null, update(`payload = ${erasedAs}`));
    await attempt(randomUUID(), update(`payload = ${erasedAs}`));
    await attempt(bob.id, update(`payload = '{"text":"other words"}'`));
    for (const extra of ["seq = 99", "occurred_at = now()", "actor = 'system'", "kind = 'TX_STATE'", "client_key = 'x'"]) {
      await attempt(bob.id, update(`payload = ${erasedAs}, ${extra}`));
    }
    await attempt(bob.id, update(`payload = ${erasedAs}`, `group_id = '${id}' AND kind = 'MEMBER_JOINED'`));
    await attempt(bob.id, `DELETE FROM chat_events WHERE id = '${sent.id}'`);
    expect((await erase(bob, id, sent.id)).statusCode).toBe(200);
    await attempt(bob.id, update(`payload = ${erasedAs}`));
  });
});
