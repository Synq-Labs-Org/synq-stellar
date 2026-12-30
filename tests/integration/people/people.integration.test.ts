/**
 * Usernames, contact requests, direct chats, group invitations, invite links and photos through the real server,
 * identity service and database. LOCAL_UNIT: a fixture chain and the software (EMULATOR) authenticator.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call, createActor, type Actor } from "../../../apps/api/test/support.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { LocalChain } from "../identity-api/local-chain.ts";
import { ORIGIN, startServer } from "../identity-api/support.ts";
import { openStream } from "../tenancy/client.ts";
import { closeServer, createDatabase } from "../tenancy/database.ts";
import { observed } from "../tenancy/world.ts";
import { jpeg, png, pngChunk, textChunk, webp } from "./images.ts";

// Generous, so that a busy machine does not turn into a failure.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let db: Awaited<ReturnType<typeof createDatabase>>;
let server: Awaited<ReturnType<typeof startServer>>;
let base: string;
beforeAll(async () => {
  db = await createDatabase();
  server = await startServer(db.pool, new LocalChain());
  base = `http://127.0.0.1:${(server.app.server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await closeServer(server.app);
  await db.drop();
});

type Method = "GET" | "POST" | "DELETE";
const send = (actor: Actor | null, method: Method, url: string, body: unknown = method === "GET" ? undefined : {}, headers: Record<string, string> = {}) =>
  call(server.app, actor, method, url, body, headers);
const ok = async (actor: Actor | null, method: Method, url: string, body?: unknown) => {
  const response = await send(actor, method, url, body);
  if (response.statusCode !== 200) throw new Error(`${method} ${url}: ${response.statusCode} ${response.body}`);
  return response.json();
};
const outcome = async (response: ReturnType<typeof send>): Promise<string> => {
  const r = await response;
  return r.statusCode === 200 ? "OK" : r.json().error.code as string;
};
const count = async (sql: string, ...values: unknown[]): Promise<number> => (await db.pool.query(sql, values)).rows.length;

let serial = 0;
/** A member with a username and a session. */
async function member(label = "m"): Promise<Actor & { name: string }> {
  const name = `${label}_${(++serial).toString().padStart(3, "0")}`;
  const actor = await createActor(db.pool, `Person ${name}`);
  await db.pool.query("UPDATE users SET username = $2 WHERE id = $1", [actor.id, name]);
  return { ...actor, name };
}
const ask = (from: Actor, to: Actor) => send(from, "POST", "/v1/people/requests", { personId: to.id });
const requestId = async (from: Actor, to: Actor): Promise<string> => (await ok(from, "POST", "/v1/people/requests", { personId: to.id })).person.requestId;
async function contacts(a: Actor, b: Actor): Promise<string> {
  return (await ok(b, "POST", `/v1/people/requests/${await requestId(a, b)}/accept`)).chatId;
}
const view = (actor: Actor) => ok(actor, "GET", "/v1/people");
const find = (actor: Actor, username: string) => send(actor, "GET", `/v1/people/find?username=${encodeURIComponent(username)}`);
const say = (actor: Actor, chat: string, text = "hello") => send(actor, "POST", `/v1/chats/${chat}/messages`, { text });
const isContact = async (a: Actor, b: Actor) => (await count("SELECT 1 FROM contacts WHERE $1 IN (a, b) AND $2 IN (a, b)", a.id, b.id)) === 1;

// Sign-up, from an address of the test's choosing.
const from = (ip: string, method: "GET" | "POST", url: string, body?: object) => server.app.inject({
  method, url, remoteAddress: ip,
  headers: { ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": randomUUID(), "content-type": "application/json" }) },
  ...(body ? { payload: JSON.stringify(body) } : {}),
});
let address = 0;
const nextIp = () => `10.1.${Math.floor(++address / 250)}.${address % 250}`;
const begin = (ip: string, extra: object = {}) => from(ip, "POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: "New member", ...extra });
async function finish(ip: string, challenge: Awaited<ReturnType<typeof begin>>) {
  const device = new SoftwareAuthenticator(ORIGIN);
  const attestation = device.register(challenge.json().publicKey);
  const response = await from(ip, "POST", "/v1/auth/verify", { challengeId: challenge.json().challengeId, credential: { type: "REGISTRATION", ...attestation } });
  expect(response.statusCode).toBe(200);
  const token = String(response.headers["set-cookie"]).split(";")[0]!.split("=")[1]!;
  return { id: response.json().user.id as string, token, username: response.json().user.username as string | null };
}
const status = async (name: string, ip = nextIp()) => (await from(ip, "GET", `/v1/usernames/${encodeURIComponent(name)}`)).json().status as string;
const code = (r: { statusCode: number; json(): { error: { code: string } } }) => r.statusCode === 200 ? "OK" : r.json().error.code;

describe("usernames", () => {
  it("takes capitals and a leading @, and refuses look-alikes and names that could pass for the service", async () => {
    expect(await status("@Rahul_1")).toBe("AVAILABLE");
    // Kelvin sign, Cyrillic a, full width, a space, too short, too long, a digit or underscore first.
    for (const bad of ["\u212Airan", "r\u0430hul", "\uFF52ahul", "ra hul", "ab", "a".repeat(21), "1abc", "_abc", "@@abc"]) {
      expect([bad, await status(bad)]).toEqual([bad, "INVALID"]);
    }
    for (const name of ["sync", "Admin", "adm1n", "s_u_p_p_o_r_t", "help", "security", "stellar", "official", "sync_support", "syncpayments", "admin_rahul", "stellar99"]) {
      expect([name, await status(name)]).toEqual([name, "RESERVED"]);
      expect(code(await begin(nextIp(), { username: name }))).toBe("USERNAME_RESERVED");
    }
    for (const name of ["helpful", "insync", "teamwork", "banksy"]) expect([name, await status(name)]).toEqual([name, "AVAILABLE"]);
    expect(code(await begin(nextIp(), { username: "r\u0430hul" }))).toBe("USERNAME_INVALID");
  });

  it("gives a name claimed by many sign-ups at once to exactly one, before anyone makes a passkey", async () => {
    const ips = Array.from({ length: 8 }, nextIp);
    const challenges = await Promise.all(ips.map((ip) => begin(ip, { username: "@Wanted_name" })));
    expect(challenges.map(code).sort()).toEqual(["OK", ...Array<string>(7).fill("USERNAME_TAKEN")]);
    const winner = challenges.findIndex((c) => c.statusCode === 200);
    expect([await status("wanted_name"), await status("wanted_name", ips[winner]!)]).toEqual(["TAKEN", "AVAILABLE"]);
    const made = await finish(ips[winner]!, challenges[winner]!);
    expect(made.username).toBe("wanted_name");
    expect(await status("wanted_name", ips[winner]!)).toBe("TAKEN");
    expect((await ok(made, "GET", "/v1/auth/session")).user.username).toBe("wanted_name");
    expect((await ok(await member(), "GET", "/v1/people/find?username=%40WANTED_NAME")).person.userId).toBe(made.id);
  });

  it("frees a name after a failed or abandoned ceremony, and lets the same address try again", async () => {
    const ip = nextIp();
    const failed = await begin(ip, { username: "second_try" });
    const refused = await from(ip, "POST", "/v1/auth/verify", {
      challengeId: failed.json().challengeId, credential: { type: "REGISTRATION", credentialId: "a", clientDataJSON: "a", attestationObject: "a" } });
    expect(refused.statusCode).not.toBe(200);
    expect(await status("second_try")).toBe("AVAILABLE");

    await begin(ip, { username: "walked_away" });
    expect(code(await begin(nextIp(), { username: "walked_away" }))).toBe("USERNAME_TAKEN");
    // The same address may take its own hold over: a cancelled passkey prompt is not a lock-out.
    const again = await begin(ip, { username: "walked_away" });
    expect(code(again)).toBe("OK");
    await db.pool.query("UPDATE username_holds SET expires_at = now() - interval '1 second' WHERE username = 'walked_away'");
    expect(await status("walked_away")).toBe("AVAILABLE");
    expect(code(await begin(nextIp(), { username: "walked_away" }))).toBe("OK");
  });

  it("keeps the account, without the name, when two ceremonies from one address both finish", async () => {
    const ip = nextIp();
    const first = await begin(ip, { username: "one_address" });
    const second = await begin(ip, { username: "one_address" });
    expect((await finish(ip, first)).username).toBe("one_address");
    expect((await finish(ip, second)).username).toBeNull();
  });

  it("limits the names one address holds, also in parallel", async () => {
    const ip = nextIp();
    const results = await Promise.all(Array.from({ length: 9 }, (_, i) => begin(ip, { username: `hoard_${i}` })));
    expect(results.map(code).sort()).toEqual([...Array<string>(5).fill("OK"), ...Array<string>(4).fill("RATE_LIMITED")]);
  });

  it("lets a member without one choose once, and only one of two get the same name", async () => {
    const [a, b] = [await createActor(db.pool, "Old A"), await createActor(db.pool, "Old B")];
    expect((await ok(a, "GET", "/v1/me")).username).toBeNull();
    const results = await Promise.all([a, b].map((m) => outcome(send(m, "POST", "/v1/me/username", { username: "@Both_want" }))));
    expect([...results].sort()).toEqual(["OK", "USERNAME_TAKEN"]);
    const winner = results[0] === "OK" ? a : b;
    expect((await ok(winner, "GET", "/v1/me")).username).toBe("both_want");
    expect(await outcome(send(winner, "POST", "/v1/me/username", { username: "another" }))).toBe("USERNAME_ALREADY_SET");
    await begin(nextIp(), { username: "being_made" });
    expect(await outcome(send(results[0] === "OK" ? b : a, "POST", "/v1/me/username", { username: "being_made" }))).toBe("USERNAME_TAKEN");
  });
});

describe("search", () => {
  it("finds exactly the username, with the button for the state they are in", async () => {
    const [a, b] = [await member(), await member("rahul")];
    for (const miss of [b.name.slice(0, -1), "rahul", "%", `${b.name}x`, "admin", ""]) {
      expect([miss, (await find(a, miss)).statusCode]).toEqual([miss, miss === "" ? 400 : 404]);
    }
    const relation = async (who: Actor) => (await find(who, b.name)).json().person.relation;
    expect([await relation(a), await relation(b)]).toEqual(["NONE", "SELF"]);
    const id = await requestId(a, b);
    expect(await relation(a)).toBe("REQUESTED");
    expect((await find(b, a.name)).json().person).toMatchObject({ relation: "INCOMING", requestId: id });
    await ok(b, "POST", `/v1/people/requests/${id}/accept`);
    expect((await find(a, b.name)).json().person).toMatchObject({ relation: "CONTACT", chatId: expect.any(String) });
    await ok(a, "POST", `/v1/people/blocks/${b.id}`);
    expect(await relation(a)).toBe("BLOCKED");
  });

  it("is rate limited, also in parallel", async () => {
    const a = await member();
    const results = await Promise.all(Array.from({ length: 45 }, () => outcome(find(a, "nobody_here"))));
    expect(results.filter((r) => r === "RESOURCE_NOT_FOUND").length).toBeLessThanOrEqual(31);
    expect(results.filter((r) => r === "RATE_LIMITED").length).toBeGreaterThanOrEqual(14);
  });
});

describe("contact requests", () => {
  it("makes two people who ask each other at the same moment contacts at once", async () => {
    for (let i = 0; i < 5; i++) {
      const [a, b] = [await member(), await member()];
      expect((await Promise.all([ask(a, b), ask(b, a)])).map((r) => r.statusCode)).toEqual([200, 200]);
      expect(await isContact(a, b)).toBe(true);
      expect(await count("SELECT 1 FROM direct_chats WHERE $1 IN (a, b) AND $2 IN (a, b)", a.id, b.id)).toBe(1);
      for (const who of [a, b]) expect((await view(who)).incoming.concat((await view(who)).outgoing)).toEqual([]);
    }
  });

  it("answers a second accept the same, also at the same moment", async () => {
    const [a, b] = [await member(), await member()];
    const id = await requestId(a, b);
    const both = await Promise.all([1, 2, 3].map(() => ok(b, "POST", `/v1/people/requests/${id}/accept`)));
    expect(new Set(both.map((r) => r.chatId)).size).toBe(1);
    expect(await ok(b, "POST", `/v1/people/requests/${id}/accept`)).toEqual(both[0]);
  });

  it.each(["cancel", "decline", "block"] as const)("settles accept racing %s one way or the other", async (rival) => {
    for (let i = 0; i < 6; i++) {
      const [a, b] = [await member(), await member()];
      const id = await requestId(a, b);
      const other = () => rival === "cancel" ? send(a, "DELETE", `/v1/people/requests/${id}`)
        : send(b, "POST", `/v1/people/requests/${id}/${rival}`);
      const accept = () => send(b, "POST", `/v1/people/requests/${id}/accept`);
      const [first, second] = i % 2 ? await Promise.all([accept(), other()]) : (await Promise.all([other(), accept()])).reverse() as [never, never];
      // Exactly one of the two wins, and the rows say the same.
      expect([first.statusCode, second.statusCode].sort()).toEqual([200, 404]);
      expect(await isContact(a, b)).toBe(first.statusCode === 200);
      if (rival === "block") expect(await count("SELECT 1 FROM blocks WHERE blocker = $1", b.id)).toBe(first.statusCode === 200 ? 0 : 1);
    }
  });

  it("does not tell the sender of a decline, or let them detect the 30 days", async () => {
    const [a, b, control] = [await member(), await member(), await member()];
    const id = await requestId(a, b);
    await requestId(a, control);
    const seen = async () => (await view(a)).outgoing.map((o: { person: { relation: string } }) => o.person.relation);
    const before = (await view(a)).cursor;
    await ok(b, "POST", `/v1/people/requests/${id}/decline`);
    // Nothing reaches the sender.
    expect((await ok(a, "GET", `/v1/people/events?after=${before}`)).events).toEqual([]);
    expect(await seen()).toEqual(["REQUESTED", "REQUESTED"]);
    expect((await view(b)).incoming).toEqual([]);
    expect((await ok(a, "POST", "/v1/people/requests", { personId: b.id })).person).toMatchObject({ relation: "REQUESTED", requestId: id });

    // Taking it back and asking again reads like any request, and is not delivered.
    await ok(a, "DELETE", `/v1/people/requests/${id}`);
    const bBefore = (await view(b)).cursor;
    const again = (await ok(a, "POST", "/v1/people/requests", { personId: b.id })).person;
    expect(again.relation).toBe("REQUESTED");
    expect((await view(a)).outgoing).toHaveLength(2);
    expect([(await view(b)).incoming, (await ok(b, "GET", `/v1/people/events?after=${bBefore}`)).events]).toEqual([[], []]);
    expect((await send(b, "POST", `/v1/people/requests/${again.requestId}/accept`)).statusCode).toBe(404);

    // After 30 days it arrives.
    await db.pool.query("UPDATE contact_declines SET declined_at = now() - interval '31 days' WHERE decliner = $1", [b.id]);
    await ok(a, "POST", "/v1/people/requests", { personId: b.id });
    expect((await view(b)).incoming).toHaveLength(1);
  });

  it("lets the one who declined add at any time", async () => {
    const [a, b] = [await member(), await member()];
    await ok(b, "POST", `/v1/people/requests/${await requestId(a, b)}/decline`);
    expect((await find(b, a.name)).json().person.relation).toBe("NONE");
    expect((await ok(b, "POST", "/v1/people/requests", { personId: a.id })).person.relation).toBe("CONTACT");
    expect(await isContact(a, b)).toBe(true);
  });

  it("answers someone blocked as it would for nobody, and unblocking restores nothing", async () => {
    const [a, b] = [await member(), await member()];
    await contacts(a, b);
    await ok(b, "POST", `/v1/people/blocks/${a.id}`);
    expect(observed(await find(a, b.name))).toBe(observed(await find(a, "nobody_has_this")));
    expect(observed(await ask(a, b))).toBe(observed(await send(a, "POST", "/v1/people/requests", { personId: randomUUID() })));
    await ok(b, "DELETE", `/v1/people/blocks/${a.id}`);
    expect(await isContact(a, b)).toBe(false);
    expect((await find(a, b.name)).json().person.relation).toBe("NONE");
    expect(await outcome(send(b, "POST", "/v1/people/requests", { personId: b.id }))).toBe("REQUEST_INVALID");
    await ok(b, "POST", `/v1/people/blocks/${a.id}`);
    expect(await outcome(ask(b, a))).toBe("BLOCKED_BY_YOU");
  });

  it("allows 20 new requests a day and 50 open, also in parallel", async () => {
    const a = await member();
    const others = [];
    for (let i = 0; i < 26; i++) others.push(await member());
    const results = await Promise.all(others.slice(0, 25).map((other) => outcome(ask(a, other))));
    expect(results.sort()).toEqual([...Array<string>(20).fill("OK"), ...Array<string>(5).fill("REQUEST_LIMIT")]);
    // A cancelled one still counts for the day.
    const [first] = (await view(a)).outgoing;
    await ok(a, "DELETE", `/v1/people/requests/${first.requestId}`);
    expect(await outcome(ask(a, others[25]!))).toBe("REQUEST_LIMIT");

    const b = await member();
    for (let i = 0; i < 49; i++) {
      await db.pool.query("INSERT INTO contact_requests (id, sender, recipient, state, created_at) VALUES ($1, $2, $3, 'PENDING', now() - interval '2 days')",
        [randomUUID(), b.id, (await createActor(db.pool, "Open")).id]);
    }
    expect((await Promise.all(others.slice(0, 4).map((other) => outcome(ask(b, other))))).sort()).toEqual(["OK", "REQUEST_LIMIT", "REQUEST_LIMIT", "REQUEST_LIMIT"]);
  });
});

describe("direct chat", () => {
  it("has no chat before acceptance, then carries messages and unread counts", async () => {
    const [a, b] = [await member(), await member()];
    await requestId(a, b);
    expect((await view(a)).chats).toEqual([]);
    const chat = (await ok(b, "POST", `/v1/people/requests/${(await view(b)).incoming[0].requestId}/accept`)).chatId;
    for (const text of ["one", "two"]) expect(await outcome(say(a, chat, text))).toBe("OK");
    expect((await view(b)).unread).toEqual({ messages: 2, requests: 0 });
    expect((await view(a)).unread.messages).toBe(0);
    await ok(b, "POST", `/v1/chats/${chat}/read`, { seq: "1" });
    expect((await view(b)).chats[0]).toMatchObject({ chatId: chat, unread: 1, lastSeq: "2", open: true });
    await ok(b, "POST", `/v1/chats/${chat}/read`, { seq: "999" });
    expect((await view(b)).unread.messages).toBe(0);
    const page = await ok(b, "GET", `/v1/chats/${chat}/messages?after=1`);
    expect([page.messages.map((m: { text: string }) => m.text), page.cursor, page.open]).toEqual([["two"], "2", true]);
    for (const text of ["", "x".repeat(4001)]) expect((await say(a, chat, text)).statusCode).toBe(400);
  });

  it("closes alike after a removal and after a block, and keeps what was said readable", async () => {
    const seen = [];
    for (const end of ["contacts", "blocks"] as const) {
      const [a, b] = [await member(), await member()];
      const chat = await contacts(a, b);
      await ok(a, "POST", `/v1/chats/${chat}/messages`, { text: "before" });
      await ok(b, end === "contacts" ? "DELETE" : "POST", `/v1/people/${end}/${a.id}`);
      const refused = await say(a, chat);
      expect([refused.statusCode, refused.json().error.code]).toEqual([403, "CANNOT_MESSAGE"]);
      expect(await outcome(say(b, chat))).toBe("CANNOT_MESSAGE");
      const page = await ok(a, "GET", `/v1/chats/${chat}/messages`);
      expect([page.open, page.messages.length]).toEqual([false, 1]);
      const list = await view(a);
      const [entry] = list.chats;
      seen.push({
        refused: observed(refused), contacts: list.contacts, outgoing: list.outgoing, open: entry.open,
        relation: entry.person.relation, photo: entry.person.photo,
      });
    }
    expect(seen[1]).toEqual(seen[0]);
  });

  it("never stores a message that was not sent between contacts, when it races a block", async () => {
    for (let i = 0; i < 12; i++) {
      const [a, b] = [await member(), await member()];
      const chat = await contacts(a, b);
      const [sent, blocked] = i % 2 ? await Promise.all([say(a, chat), send(b, "POST", `/v1/people/blocks/${a.id}`)])
        : (await Promise.all([send(b, "POST", `/v1/people/blocks/${a.id}`), say(a, chat)])).reverse() as [never, never];
      expect(blocked.statusCode).toBe(200);
      expect([200, 403]).toContain(sent.statusCode);
      expect(await count("SELECT 1 FROM direct_messages WHERE chat_id = $1", chat)).toBe(sent.statusCode === 200 ? 1 : 0);
      expect(await outcome(say(a, chat))).toBe("CANNOT_MESSAGE");
    }
  });
});

describe("group invitations", () => {
  const group = async (owner: Actor) => (await ok(owner, "POST", "/v1/groups", { name: "trip" })).id as string;
  const invite = (owner: Actor, id: string, person: Actor) => send(owner, "POST", `/v1/groups/${id}/invitations`, { personId: person.id });

  it("adds accepted contacts only, who confirm", async () => {
    const [owner, friend, stranger] = [await member(), await member(), await member()];
    const id = await group(owner);
    expect(await outcome(invite(owner, id, stranger))).toBe("RESOURCE_NOT_FOUND");
    expect(await outcome(invite(owner, id, owner))).toBe("RESOURCE_NOT_FOUND");
    await contacts(owner, friend);
    const invitation = (await invite(owner, id, friend)).json().invitationId;
    expect((await invite(owner, id, friend)).json().invitationId).toBe(invitation);
    expect((await ok(friend, "GET", "/v1/groups")).groups).toEqual([]);
    expect((await view(friend)).invitations).toMatchObject([{ invitationId: invitation, groupName: "trip", person: { userId: owner.id } }]);
    expect((await view(friend)).unread.requests).toBe(1);
    expect((await view(owner)).sentInvitations).toMatchObject([{ invitationId: invitation, person: { userId: friend.id } }]);
    const joined = await Promise.all([1, 2, 3].map(() => ok(friend, "POST", `/v1/group-invitations/${invitation}/accept`)));
    expect(joined).toEqual([{ groupId: id }, { groupId: id }, { groupId: id }]);
    expect(await count("SELECT 1 FROM chat_events WHERE group_id = $1 AND kind = 'MEMBER_JOINED' AND actor = $2", id, friend.id)).toBe(1);
  });

  it.each(["contacts", "blocks"] as const)("withdraws a waiting invitation when %s end it", async (end) => {
    const [owner, friend] = [await member(), await member()];
    await contacts(owner, friend);
    const invitation = (await invite(owner, await group(owner), friend)).json().invitationId;
    await ok(friend, end === "contacts" ? "DELETE" : "POST", `/v1/people/${end}/${owner.id}`);
    expect((await view(friend)).invitations).toEqual([]);
    expect(await outcome(send(friend, "POST", `/v1/group-invitations/${invitation}/accept`))).toBe("RESOURCE_NOT_FOUND");
  });

  it("never admits someone whose contact ended first, when the two race", async () => {
    for (let i = 0; i < 8; i++) {
      const [owner, friend] = [await member(), await member()];
      await contacts(owner, friend);
      const id = await group(owner);
      const invitation = (await invite(owner, id, friend)).json().invitationId;
      const [accepted, removed] = await Promise.all([
        send(friend, "POST", `/v1/group-invitations/${invitation}/accept`), send(owner, "DELETE", `/v1/people/contacts/${friend.id}`)]);
      expect(removed.statusCode).toBe(200);
      expect(await count("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2", id, friend.id)).toBe(accepted.statusCode === 200 ? 1 : 0);
    }
  });
});

describe("invite links", () => {
  const makeLink = async (owner: Actor) => (await ok(owner, "POST", "/v1/me/invite-link")).token as string;
  const open = (actor: Actor | null, token: string) => send(actor, "GET", `/v1/invite-links/${token}`);
  const use = (actor: Actor, token: string) => send(actor, "POST", `/v1/invite-links/${token}/request`);

  it("shows who sent it, and sends a request from a new member after sign-up", async () => {
    const owner = await member();
    const token = await makeLink(owner);
    expect((await open(null, token)).json().person).toEqual({
      userId: owner.id, username: owner.name, displayName: `Person ${owner.name}`, photo: null, relation: "NONE", requestId: null, chatId: null });
    const ip = nextIp();
    const made = await finish(ip, await begin(ip, { username: "came_by_link", invite: token }));
    expect((await view(owner)).incoming).toMatchObject([{ person: { userId: made.id, username: "came_by_link" } }]);
    expect((await view(made)).outgoing).toHaveLength(1);
    expect((await ok(owner, "GET", "/v1/me/invite-link")).link).toMatchObject({ used: 1, maxUses: 20 });
    // A dead or unknown link does not stop a sign-up, and sends nothing.
    await ok(owner, "DELETE", "/v1/me/invite-link");
    for (const dead of [token, "Z".repeat(43)]) {
      const other = nextIp();
      const late = await finish(other, await begin(other, { invite: dead }));
      expect((await view(late)).outgoing).toEqual([]);
    }
  });

  it("stores only the hash, and keeps one live link", async () => {
    const [owner, guest] = [await member(), await member()];
    const first = await makeLink(owner);
    const second = await makeLink(owner);
    expect((await db.pool.query("SELECT string_agg(l::text, '') AS rows FROM invite_links l")).rows[0].rows).not.toContain(second);
    expect((await open(guest, first)).statusCode).toBe(404);
    expect((await open(guest, second)).json().person.relation).toBe("NONE");
    expect(await outcome(use(owner, second))).toBe("REQUEST_INVALID");
    expect((await open(owner, second)).json().person.relation).toBe("SELF");
    expect((await use(guest, second)).json().person.relation).toBe("REQUESTED");
  });

  it("answers expired, revoked, used up and a blocking owner alike", async () => {
    const [owner, guest] = [await member(), await member()];
    const answers = async (token: string) => [observed(await open(guest, token)), observed(await use(guest, token))];
    const unknown = await answers("Q".repeat(43));
    const expired = await makeLink(owner);
    await db.pool.query("UPDATE invite_links SET expires_at = now() WHERE owner = $1", [owner.id]);
    expect(await answers(expired)).toEqual(unknown);
    const revoked = await makeLink(owner);
    await ok(owner, "DELETE", "/v1/me/invite-link");
    expect(await answers(revoked)).toEqual(unknown);
    const blocked = await makeLink(owner);
    await ok(owner, "POST", `/v1/people/blocks/${guest.id}`);
    expect(await answers(blocked)).toEqual(unknown);
    expect((await open(guest, "short")).statusCode).toBe(404);
  });

  it("takes at most 20 people, also in parallel", async () => {
    const owner = await member();
    const token = await makeLink(owner);
    for (let i = 0; i < 19; i++) {
      await db.pool.query("INSERT INTO invite_link_uses (link_id, user_id) SELECT id, $2 FROM invite_links WHERE owner = $1 AND revoked_at IS NULL",
        [owner.id, (await createActor(db.pool, "Used")).id]);
    }
    const guests = [await member(), await member(), await member(), await member()];
    const results = await Promise.all(guests.map((g) => outcome(use(g, token))));
    expect([...results].sort()).toEqual(["OK", "RESOURCE_NOT_FOUND", "RESOURCE_NOT_FOUND", "RESOURCE_NOT_FOUND"]);
    // Whoever got in may open it again; nobody else, signed in or not.
    const winner = guests[results.indexOf("OK")]!;
    expect((await use(winner, token)).statusCode).toBe(200);
    expect((await open(null, token)).statusCode).toBe(404);
  });
});

describe("photos", () => {
  const set = (actor: Actor, bytes: Buffer) => send(actor, "POST", "/v1/me/photo", { image: bytes.toString("base64") });
  const get = (actor: Actor | null, of: string) => send(actor, "GET", `/v1/users/${of}/photo`);

  it("serves each accepted kind as that image and nothing else", async () => {
    const [a, b] = [await member(), await member()];
    for (const [type, bytes] of [["image/png", png()], ["image/jpeg", jpeg()], ["image/webp", webp()]] as const) {
      const version = (await set(a, bytes)).json().photo;
      const served = await get(b, a.id);
      expect([served.statusCode, served.headers["content-type"], served.headers["x-content-type-options"]]).toEqual([200, type, "nosniff"]);
      expect(served.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(served.rawPayload.equals(bytes)).toBe(true);
      expect((await find(b, a.name)).json().person.photo).toBe(version);
    }
    expect((await get(null, a.id)).statusCode).toBe(401);
    expect((await ok(a, "DELETE", "/v1/me/photo")).photo).toBeNull();
    expect(observed(await get(b, a.id))).toBe(observed(await get(b, randomUUID())));
  });

  it("refuses other content, markup, wrong sizes, truncated and oversized files", async () => {
    const a = await member();
    const good = png();
    const bad: [string, Buffer][] = [
      ["gif", Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(60)])],
      ["html", Buffer.from("<!doctype html><html><script>alert(1)</script></html>")],
      ["svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"></svg>')],
      ["html after a signature", Buffer.concat([good.subarray(0, 8), Buffer.from("<html></html>".repeat(5))])],
      ["html in a text chunk", png(256, 256, [textChunk("<script>alert(1)</script>")])],
      ["data after the end", Buffer.concat([good, Buffer.from("tail")])],
      ["small", png(64, 64)], ["not square", jpeg(256, 200)], ["huge dimensions", png(60_000, 60_000)], ["huge webp", webp(16_000, 16_000)],
      ["truncated png", good.subarray(0, good.length - 7)], ["truncated jpeg", jpeg().subarray(0, 20)], ["truncated webp", webp().subarray(0, 30)],
      ["one byte over 100 KB", png(256, 256, [pngChunk("sPLT", Buffer.alloc(100 * 1024 + 1 - good.length - 12))])],
    ];
    for (const [name, bytes] of bad) expect([name, await outcome(set(a, bytes))]).toEqual([name, "PHOTO_INVALID"]);
    expect(await outcome(send(a, "POST", "/v1/me/photo", { image: "not base64!" }))).toBe("PHOTO_INVALID");
    // Far over is refused before it is decoded.
    expect(await outcome(set(a, Buffer.alloc(110 * 1024)))).toBe("REQUEST_INVALID");
    expect((await set(a, Buffer.alloc(200 * 1024))).statusCode).toBe(413);
    expect(await count("SELECT 1 FROM user_photos WHERE user_id = $1", a.id)).toBe(0);
  });

  it("is hidden from someone the member blocked", async () => {
    const [a, b] = [await member(), await member()];
    await set(a, png());
    await ok(a, "POST", `/v1/people/blocks/${b.id}`);
    expect(observed(await get(b, a.id))).toBe(observed(await get(b, randomUUID())));
  });
});

describe("live updates", () => {
  it("resumes after a cut without losing or repeating a message, and shows a member only their own", async () => {
    const [a, b, c, d] = [await member(), await member(), await member(), await member()];
    const chat = await contacts(a, b);
    const other = await contacts(c, d);
    const start = (await view(b)).cursor;
    const first = await openStream(base, b, null, start);
    await ok(a, "POST", `/v1/chats/${chat}/messages`, { text: "m1" });
    await first.until(() => first.text().includes("m1"));
    await ok(c, "POST", `/v1/chats/${other}/messages`, { text: "not for b" });
    first.close();
    const seen = first.seqs();
    for (const text of ["m2", "m3"]) await ok(a, "POST", `/v1/chats/${chat}/messages`, { text });
    const second = await openStream(base, b, null, String(seen.at(-1)));
    await second.until(() => second.text().includes("m3"));
    await Promise.all(["m4", "m5", "m6"].map((text) => ok(a, "POST", `/v1/chats/${chat}/messages`, { text })));
    await second.until(() => second.seqs().length >= 5);
    second.close();
    const all = [...seen, ...second.seqs()];
    expect(all).toEqual(Array.from({ length: all.length }, (_, i) => Number(start) + i + 1));
    const texts = `${first.text()}${second.text()}`;
    for (const text of ["m1", "m2", "m3", "m4", "m5", "m6"]) expect(texts.split(`"text":"${text}"`)).toHaveLength(2);
    expect(texts).not.toContain("not for b");
    // The polling page is the same view: another member's cursor gives nothing of b's.
    expect(JSON.stringify(await ok(d, "GET", "/v1/people/events?after=0"))).not.toContain("m1");
    expect((await openStream(base, null, null)).status).toBe(401);
  });
});
