/** The newest message in GET /v1/groups and GET /v1/people, through the real server and database. LOCAL_UNIT. */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendEvent, listGroups, listPeople } from "../../../packages/conversation/src/index.ts";
import { groupListSchema, peopleSchema } from "../../../packages/schemas/src/index.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";
import { call, createActor, createDatabase, testServer, type Actor } from "./support.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
let app: FastifyInstance;
beforeAll(async () => {
  db = await createDatabase();
  app = await testServer(db.pool);
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

const post = async (actor: Actor, url: string, body: object) => {
  const response = await call(app, actor, "POST", url, body);
  expect([url, response.statusCode]).toEqual([url, 200]);
  return response.json();
};
const person = (name: string) => createActor(db.pool, name);
const newGroup = async (actor: Actor, name: string): Promise<string> => (await post(actor, "/v1/groups", { name })).id;
const join = (owner: Actor, member: Actor, group: string) => joinGroupAsContact(post, owner, { actor: member, userId: member.id }, group);
const contacts = async (a: Actor, b: Actor): Promise<string> => {
  const { person: card } = await post(a, "/v1/people/requests", { personId: b.id });
  return (await post(b, `/v1/people/requests/${card.requestId}/accept`, {})).chatId;
};
const sayIn = (actor: Actor, group: string, text: string) => post(actor, `/v1/groups/${group}/messages`, { text });
const say = (actor: Actor, chat: string, text: string) => post(actor, `/v1/chats/${chat}/messages`, { text });
const groups = async (actor: Actor) => groupListSchema.parse((await call(app, actor, "GET", "/v1/groups")).json()).groups;
const lastIn = async (actor: Actor, group: string) => (await groups(actor)).find((g) => g.id === group)?.lastMessage;
const chats = async (actor: Actor) => peopleSchema.parse((await call(app, actor, "GET", "/v1/people")).json()).chats;

describe("the newest message of each group", () => {
  it("is null in an empty group and ignores what is not a message", async () => {
    const ada = await person("Ada");
    const group = await newGroup(ada, "empty");
    expect(await lastIn(ada, group)).toBeNull();
    await appendEvent(db.pool, ada.id, group, { kind: "RISK_ALERT", payload: { text: "not a message" } });
    expect(await lastIn(ada, group)).toBeNull();
    const sent = await sayIn(ada, group, "first");
    await appendEvent(db.pool, ada.id, group, { kind: "RISK_ALERT", payload: { text: "later, still not a message" } });
    expect(await lastIn(ada, group)).toEqual({ text: "first", senderName: "Ada", at: sent.occurredAt });
  });

  it("answers for several groups in one read, each with its own newest message", async () => {
    const [ada, bo] = [await person("Ada"), await person("Bo")];
    const ids = [await newGroup(ada, "one"), await newGroup(ada, "two"), await newGroup(ada, "three")];
    await join(ada, bo, ids[0]!);
    await sayIn(ada, ids[0]!, "old");
    await sayIn(bo, ids[0]!, "new in one");
    await sayIn(ada, ids[1]!, "new in two");
    let queries = 0;
    const counting = { query: (...args: Parameters<typeof db.pool.query>) => { queries++; return db.pool.query(...args); } } as unknown as typeof db.pool;
    const list = await listGroups(counting, ada.id);
    expect(queries).toBe(1);
    expect(list.map((g) => [g.name, g.lastMessage?.text ?? null, g.lastMessage?.senderName ?? null]))
      .toEqual([["one", "new in one", "Bo"], ["two", "new in two", "Ada"], ["three", null, null]]);
  });

  it("is not given to a non-member or a former member, and does not name a sender who left", async () => {
    const [ada, bo, eve] = [await person("Ada"), await person("Bo"), await person("Eve")];
    const group = await newGroup(ada, "private");
    await sayIn(ada, group, "before Bo joined");
    await join(ada, bo, group);
    // The whole history is readable after joining, so the preview is too.
    expect(await lastIn(bo, group)).toMatchObject({ text: "before Bo joined", senderName: "Ada" });
    expect(await groups(eve)).toEqual([]);
    await sayIn(bo, group, "from Bo");
    await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [group, bo.id]);
    expect(await groups(bo)).toEqual([]);
    expect(await lastIn(ada, group)).toMatchObject({ text: "from Bo", senderName: "Former or unknown member" });
  });

  it("is one line of plain text, cut at 120 characters without splitting a pair", async () => {
    const ada = await person("Ada");
    const group = await newGroup(ada, "long");
    const cut = async (text: string) => {
      await sayIn(ada, group, text);
      return (await lastIn(ada, group))!.text;
    };
    expect(await cut("x".repeat(4000))).toBe("x".repeat(120));
    expect(await cut(`${"a".repeat(119)}😀tail`)).toBe(`${"a".repeat(119)}😀`);
    expect(await cut(`${"a".repeat(120)}😀`)).toBe("a".repeat(120));
    expect(await cut("😀".repeat(200))).toBe("😀".repeat(120));
    expect(await cut("  <img src=x onerror=alert(1)>\r\n\n\tsecond &amp; line  ")).toBe("<img src=x onerror=alert(1)> second &amp; line");
  });
});

describe("the newest message of each direct chat", () => {
  it("is null in an empty chat and given per chat to its two people only", async () => {
    const [ada, bo, cy, eve] = [await person("Ada"), await person("Bo"), await person("Cy"), await person("Eve")];
    const withBo = await contacts(ada, bo);
    const withCy = await contacts(ada, cy);
    expect((await chats(ada)).map((c) => c.lastMessage)).toEqual([null, null]);
    await say(ada, withBo, "to Bo");
    const sent = await say(cy, withCy, `${"b".repeat(119)}👍👍`);
    const list = await chats(ada);
    expect(list.map((c) => [c.chatId, c.lastMessage?.senderName, c.lastMessage?.text]))
      .toEqual([[withCy, "Cy", `${"b".repeat(119)}👍`], [withBo, "Ada", "to Bo"]]);
    expect(list[0]!.lastMessage!.at).toBe(sent.sentAt);
    expect(list[0]!.lastAt).toBe(sent.sentAt);
    expect((await chats(bo)).map((c) => c.lastMessage?.text)).toEqual(["to Bo"]);
    expect(await chats(eve)).toEqual([]);
    expect((await listPeople(db.pool, eve.id)).chats).toEqual([]);
  });

  it("shows after a block only what both can still open, and nothing sent afterwards", async () => {
    const [ada, bo] = [await person("Ada"), await person("Bo")];
    const chat = await contacts(ada, bo);
    await say(bo, chat, "before the block");
    await post(ada, `/v1/people/blocks/${bo.id}`, {});
    expect((await call(app, bo, "POST", `/v1/chats/${chat}/messages`, { text: "after" }, { "idempotency-key": randomUUID() })).statusCode).not.toBe(200);
    for (const who of [ada, bo]) {
      // The same rule as opening the chat: a closed chat stays readable.
      expect((await call(app, who, "GET", `/v1/chats/${chat}/messages`)).json().messages.map((m: { text: string }) => m.text)).toEqual(["before the block"]);
      expect((await chats(who))[0]).toMatchObject({ open: false, lastMessage: { text: "before the block", senderName: "Bo" } });
    }
  });
});
