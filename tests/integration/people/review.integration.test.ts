/**
 * Expiry, what a block leaves visible, unwanted characters, held and look-alike names, image extras and the upkeep of the
 * live stream, through the real server, identity service and database. LOCAL_UNIT: a fixture chain and the software (EMULATOR) authenticator.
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
import { listPeople } from "../../../packages/conversation/src/index.ts";
import { pruneExpired } from "../../../packages/ledger/src/index.ts";
import { jpeg, png, pngChunk, segment, webp, webpWith } from "./images.ts";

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
const requestId = async (from: Actor, to: Actor): Promise<string> => (await ok(from, "POST", "/v1/people/requests", { personId: to.id })).person.requestId;
async function contacts(a: Actor, b: Actor): Promise<string> {
  return (await ok(b, "POST", `/v1/people/requests/${await requestId(a, b)}/accept`)).chatId;
}
const view = (actor: Actor) => ok(actor, "GET", "/v1/people");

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

describe("group invitations", () => {
  const invite = (owner: Actor, group: string, person: Actor) => send(owner, "POST", `/v1/groups/${group}/invitations`, { personId: person.id });

  it("last 7 days, then read as withdrawn, and can be sent again", async () => {
    const [owner, friend] = [await member(), await member()];
    await contacts(owner, friend);
    const group = (await ok(owner, "POST", "/v1/groups", { name: "trip" })).id as string;
    const first = (await invite(owner, group, friend)).json().invitationId as string;
    const [waiting] = (await view(friend)).invitations;
    const days = (Date.parse(waiting.expiresAt) - Date.parse(waiting.createdAt)) / 86_400_000;
    expect(Math.round(days * 100) / 100).toBe(7);
    await db.pool.query("UPDATE group_invitations SET expires_at = now() WHERE id = $1", [first]);
    expect([(await view(friend)).invitations, (await view(owner)).sentInvitations, (await view(friend)).unread.requests]).toEqual([[], [], 0]);
    for (const path of ["accept", "decline"]) expect(await outcome(send(friend, "POST", `/v1/group-invitations/${first}/${path}`))).toBe("RESOURCE_NOT_FOUND");
    expect(await outcome(send(owner, "DELETE", `/v1/groups/${group}/invitations/${first}`))).toBe("RESOURCE_NOT_FOUND");
    const second = (await invite(owner, group, friend)).json().invitationId as string;
    expect(second).not.toBe(first);
    expect(await outcome(send(friend, "POST", `/v1/group-invitations/${second}/accept`))).toBe("OK");
  });
});

describe("what a block leaves to see", () => {
  it("answers for the photo alike after a removal and after a block", async () => {
    const answers = [];
    for (const end of ["contacts", "blocks"] as const) {
      const [a, b] = [await member(), await member()];
      await ok(a, "POST", "/v1/me/photo", { image: png().toString("base64") });
      await contacts(a, b);
      expect((await send(b, "GET", `/v1/users/${a.id}/photo`)).statusCode).toBe(200);
      await ok(a, end === "contacts" ? "DELETE" : "POST", `/v1/people/${end}/${b.id}`);
      answers.push(observed(await send(b, "GET", `/v1/users/${a.id}/photo`)));
      expect((await view(b)).chats[0].person.photo).toBeNull();
    }
    expect(answers[1]).toBe(answers[0]);
  });

  it("reads a blocker's invite link as an expired one to the signed-in blocked person", async () => {
    const [owner, guest, other] = [await member(), await member(), await member()];
    const token = (await ok(owner, "POST", "/v1/me/invite-link")).token as string;
    await ok(owner, "POST", `/v1/people/blocks/${guest.id}`);
    const blocked = observed(await send(guest, "GET", `/v1/invite-links/${token}`));
    await db.pool.query("UPDATE invite_links SET expires_at = now() WHERE owner = $1", [owner.id]);
    expect(blocked).toBe(observed(await send(other, "GET", `/v1/invite-links/${token}`)));
  });
});

describe("unwanted characters", () => {
  const BAD = ["a\u0000b", "a\u0007b", "a\u007fb", "a\u0085b", "a\u202eb", "a\u2066b", "a\ud800b"];

  it("refuses them in a display name before anything is held", async () => {
    for (const [i, displayName] of [...BAD, "two\nlines"].entries()) {
      const ip = nextIp();
      const response = await begin(ip, { username: `clean_name_${i}`, displayName });
      expect([i, response.statusCode, code(response)]).toEqual([i, 400, "REQUEST_INVALID"]);
      expect(await status(`clean_name_${i}`)).toBe("AVAILABLE");
    }
    expect(code(await begin(nextIp(), { displayName: "\u{1F469}\u200d\u{1F4BB} \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645" }))).toBe("OK");
  });

  it("refuses them in messages and group names with a 400 that leaves the key free", async () => {
    const [a, b] = [await member(), await member()];
    const chat = await contacts(a, b);
    const group = (await ok(a, "POST", "/v1/groups", { name: "clean" })).id as string;
    for (const url of [`/v1/chats/${chat}/messages`, `/v1/groups/${group}/messages`]) {
      for (const text of BAD) {
        const key = { "idempotency-key": randomUUID() };
        const response = await send(a, "POST", url, { text }, key);
        expect([url, response.statusCode, code(response)]).toEqual([url, 400, "REQUEST_INVALID"]);
        expect((await send(a, "POST", url, { text: "line one\nline two\r\n\tand \u{1F468}\u200d\u{1F469}\u200d\u{1F467}" }, key)).statusCode).toBe(200);
      }
    }
    for (const name of BAD) expect((await send(a, "POST", "/v1/groups", { name })).statusCode).toBe(400);
  });
});

describe("held names", () => {
  const expiry = async (name: string) => (await db.pool.query<{ expires_at: Date }>("SELECT expires_at FROM username_holds WHERE username = $1", [name])).rows[0]!.expires_at;
  const age = (name: string, interval: string) => db.pool.query("UPDATE username_holds SET expires_at = now() - $2::interval WHERE username = $1", [name, interval]);

  const holdIt = async (ip: string, name: string) => code(await begin(ip, { username: name }));

  it("keeps its first expiry when renewed, and lets the same address hold it once more as soon as it ends", async () => {
    const ip = nextIp();
    await holdIt(ip, "clinger");
    await db.pool.query("UPDATE username_holds SET expires_at = now() + interval '20 seconds' WHERE username = 'clinger'");
    const first = await expiry("clinger");
    expect(await holdIt(ip, "clinger")).toBe("OK");
    expect(await expiry("clinger")).toEqual(first);
    // The prompt was cancelled and they are back later: the name is still theirs to take.
    await age("clinger", "1 second");
    expect(await status("clinger", ip)).toBe("AVAILABLE");
    expect(await holdIt(ip, "clinger")).toBe("OK");
    expect((await expiry("clinger")).getTime()).toBeGreaterThan(first.getTime());
  });

  it("tells that address alone to wait after the second hold in a row, and starts over after the pause", async () => {
    const ip = nextIp();
    await holdIt(ip, "waiter");
    await age("waiter", "1 second");
    await holdIt(ip, "waiter");
    await age("waiter", "1 second");
    expect(await status("waiter", ip)).toBe("WAIT");
    const refused = await begin(ip, { username: "waiter" });
    expect([refused.statusCode, code(refused)]).toEqual([409, "USERNAME_WAIT"]);
    expect(await status("waiter")).toBe("AVAILABLE");
    await age("waiter", "6 minutes");
    expect(await status("waiter", ip)).toBe("AVAILABLE");
    expect(await holdIt(ip, "waiter")).toBe("OK");
    await age("waiter", "1 second");
    expect(await holdIt(ip, "waiter")).toBe("OK");
  });

  it("serves two people behind one address, and counts afresh once someone else has held the name", async () => {
    const [shared, elsewhere] = [nextIp(), nextIp()];
    // Each has their own name.
    expect([await holdIt(shared, "asha_n"), await holdIt(shared, "ben_n")]).toEqual(["OK", "OK"]);
    // Both want one name, one after the other: the second is not refused.
    await holdIt(shared, "wanted_by_two");
    await age("wanted_by_two", "1 second");
    expect(await holdIt(shared, "wanted_by_two")).toBe("OK");
    await age("wanted_by_two", "1 second");
    expect(await holdIt(shared, "wanted_by_two")).toBe("USERNAME_WAIT");
    // Someone elsewhere takes it; while they hold it everyone else reads TAKEN, and their hold is their first.
    expect(await holdIt(elsewhere, "wanted_by_two")).toBe("OK");
    expect([await status("wanted_by_two", shared), await holdIt(shared, "wanted_by_two")]).toEqual(["TAKEN", "USERNAME_TAKEN"]);
    await age("wanted_by_two", "1 second");
    expect(await holdIt(elsewhere, "wanted_by_two")).toBe("OK");
    await age("wanted_by_two", "1 second");
    expect(await holdIt(shared, "wanted_by_two")).toBe("OK");
  });

  it("does not start a new window after a failed ceremony", async () => {
    const ip = nextIp();
    const made = await begin(ip, { username: "faker" });
    await db.pool.query("UPDATE username_holds SET expires_at = now() + interval '20 seconds' WHERE username = 'faker'");
    const first = await expiry("faker");
    await from(ip, "POST", "/v1/auth/verify", { challengeId: made.json().challengeId, credential: { type: "REGISTRATION", credentialId: "a", clientDataJSON: "a", attestationObject: "a" } });
    expect(await status("faker")).toBe("AVAILABLE");
    expect(code(await begin(ip, { username: "faker" }))).toBe("OK");
    expect(await expiry("faker")).toEqual(first);
  });

  it("is not taken from whoever holds it now by a ceremony that outlived its own hold", async () => {
    const [slow, fast] = [nextIp(), nextIp()];
    const late = await begin(slow, { username: "handover" });
    await age("handover", "1 second");
    const holder = await begin(fast, { username: "handover" });
    expect((await finish(slow, late)).username).toBeNull();
    expect((await finish(fast, holder)).username).toBe("handover");
  });
});

describe("preference edits", () => {
  it("refuse the characters a message may not hold, in every string", async () => {
    const a = await member();
    const group = (await ok(a, "POST", "/v1/groups", { name: "prefs" })).id as string;
    await ok(a, "POST", `/v1/groups/${group}/messages`, { text: "objective: income" });
    const { revision } = (await ok(a, "POST", `/v1/groups/${group}/preferences`)).preference;
    const set = (value: unknown, extra: object = {}) => ({ status: "set", value, unit: "text", sourceMessageIds: [], ...extra });
    const confirm = (edits: object) => send(a, "POST", `/v1/groups/${group}/preferences/confirm`, { revision, edits });
    for (const edits of [
      { objective: set("in\u0000come") }, { objective: set("in\u202ecome") }, { assets: set(["USDC", "X\u0007"]) }, { objective: set({ "a\u0000": 1 }) },
      { objective: set("income", { unit: "te\u2066xt" }) }, { objective: set("income", { sourceMessageIds: ["a\u0000"] }) },
      { objective: { status: "unresolved", reason: "no\u0000", unit: "text", sourceMessageIds: [] } },
    ]) {
      const response = await confirm(edits);
      expect([edits, response.statusCode, code(response)]).toEqual([edits, 400, "REQUEST_INVALID"]);
    }
    // Control: two lines are ordinary.
    const plain = await confirm({ objective: { status: "unresolved", reason: "one\ntwo", unit: "text", sourceMessageIds: [] } });
    expect(code(plain)).not.toBe("REQUEST_INVALID");
  });
});

describe("look-alikes of reserved names", () => {
  it("are refused on the whole name and on its parts", async () => {
    for (const name of ["he1p", "wa11et", "officia1", "supp0rt_team", "my_0fficial", "adm1n_raj", "he1pdesk", "s3curity9"]) {
      expect([name, await status(name)]).toEqual([name, "RESERVED"]);
    }
    for (const name of ["kamal1", "l33t_rider", "w4ffle", "heidi_01"]) expect([name, await status(name)]).toEqual([name, "AVAILABLE"]);
  });
});

describe("what a photo may carry", () => {
  const set = (actor: Actor, bytes: Buffer) => send(actor, "POST", "/v1/me/photo", { image: bytes.toString("base64") });
  const eoi = Buffer.from([0xff, 0xd9]);
  const plain = jpeg();
  const withSegment = (marker: number, text: string) => Buffer.concat([plain.subarray(0, 2), segment(marker, Buffer.from(text, "latin1")), plain.subarray(2)]);

  it("has nothing after the end, and no EXIF or text blocks", async () => {
    const a = await member();
    const bad: [string, Buffer][] = [
      ["jpeg with data after its end", Buffer.concat([plain, Buffer.from("hidden payload"), eoi])],
      ["jpeg with a second image", Buffer.concat([plain, plain])],
      ["jpeg with EXIF", withSegment(0xe1, "Exif\0\0GPS")],
      ["jpeg with a comment", withSegment(0xfe, "a comment")],
      ["jpeg with IPTC", withSegment(0xed, "Photoshop 3.0\0")],
      ["png with text", png(256, 256, [pngChunk("tEXt", Buffer.from("Comment\0here"))])],
      ["png with compressed text", png(256, 256, [pngChunk("zTXt", Buffer.from("Comment\0\0x"))])],
      ["png with international text", png(256, 256, [pngChunk("iTXt", Buffer.from("Comment\0\0\0\0\0here"))])],
      ["png with EXIF", png(256, 256, [pngChunk("eXIf", Buffer.from("MM\0*"))])],
      ["png with an unknown chunk", png(256, 256, [pngChunk("prVt", Buffer.from("payload"))])],
      ["webp with EXIF", webpWith("EXIF", Buffer.from("MM\0*"))],
      ["webp with XMP", webpWith("XMP ", Buffer.from("<x:xmpmeta/>"))],
      ["webp with an unknown chunk", webpWith("JUNK", Buffer.from("payload"))],
      ["webp with a second picture", webpWith("VP8L", webp().subarray(20))],
    ];
    for (const [name, bytes] of bad) expect([name, await outcome(set(a, bytes))]).toEqual([name, "PHOTO_INVALID"]);
    // Control: several scans, restart markers and stuffed bytes are ordinary JPEG.
    const scans = Buffer.concat([plain.subarray(0, -2), Buffer.from([0xff, 0x00, 0xff, 0xd0, 0x11]), segment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x22]), eoi]);
    for (const bytes of [plain, scans, withSegment(0xe0, "JFIF\0"), png(256, 256, [pngChunk("gAMA", Buffer.alloc(4))])]) {
      expect(await outcome(set(a, bytes))).toBe("OK");
    }
  });
});

describe("the live stream's upkeep", () => {
  it("lists people without reading the messages of every chat", async () => {
    const [a, b] = [await member(), await member()];
    const chat = await contacts(a, b);
    await db.pool.query(
      `INSERT INTO direct_messages (chat_id, seq, id, sender, body, client_key)
       SELECT $1, n, gen_random_uuid(), $2, 'x', 'k' || n FROM generate_series(1, 2000) n`, [chat, b.id]);
    await db.pool.query("UPDATE direct_chats SET next_seq = 2001, read_a = 2000, read_b = 2000 WHERE id = $1", [chat]);
    await db.pool.query("ANALYZE direct_messages");
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      const people = await listPeople(client as unknown as typeof db.pool, a.id);
      expect(people.chats[0]).toMatchObject({ unread: 0, lastSeq: "2000", lastAt: expect.any(String) });
      const { rows } = await client.query<{ read: string }>(
        "SELECT coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0) AS read FROM pg_stat_xact_user_tables WHERE relname = 'direct_messages'");
      // A handful: the planner itself looks at the ends of the index. Reading every message would be 2000.
      expect(Number(rows[0]!.read)).toBeLessThan(100);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("forgets events after 30 days, and makes a client that is too far behind reload", async () => {
    const [a, b] = [await member(), await member()];
    const chat = await contacts(a, b);
    await ok(a, "POST", `/v1/chats/${chat}/messages`, { text: "old" });
    const behind = (await view(b)).cursor;
    await ok(a, "POST", `/v1/chats/${chat}/messages`, { text: "older than the limit" });
    await db.pool.query("UPDATE member_events SET occurred_at = now() - interval '31 days' WHERE user_id = $1", [b.id]);
    const kept = (await view(b)).cursor;
    await ok(a, "POST", `/v1/chats/${chat}/messages`, { text: "recent" });
    await pruneExpired(db.pool);
    expect(await count("SELECT 1 FROM member_events WHERE user_id = $1", b.id)).toBe(1);
    for (const after of ["0", behind]) {
      const page = await send(b, "GET", `/v1/people/events?after=${after}`);
      expect([after, page.statusCode, code(page)]).toEqual([after, 410, "CURSOR_EXPIRED"]);
      const stream = await openStream(base, b, null, after);
      await stream.until(() => false);
      expect([stream.seqs(), stream.text().includes("CURSOR_EXPIRED")]).toEqual([[], true]);
    }
    // Nothing is lost for one who was only just caught up, and the messages themselves all remain.
    expect((await ok(b, "GET", `/v1/people/events?after=${kept}`)).events.map((e: { message: { text: string } }) => e.message.text)).toEqual(["recent"]);
    expect((await ok(b, "GET", `/v1/chats/${chat}/messages`)).messages).toHaveLength(3);
    // With everything forgotten, the cursor the reload gives still works.
    await db.pool.query("UPDATE member_events SET occurred_at = now() - interval '31 days'");
    await pruneExpired(db.pool);
    const { cursor } = await view(b);
    expect((await ok(b, "GET", `/v1/people/events?after=${cursor}`)).events).toEqual([]);
  });
});
