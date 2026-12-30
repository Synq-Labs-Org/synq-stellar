import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptGroupInvitation, appendEvent, createEventHub, createGroup, createInviteLink, createPool, getGroup, inviteToGroup,
  listGroups, listMembers, listPeople, openInviteLink, postMessage, readEvents, removeContact, requestByInviteLink, revokeInviteLink, sendRequest,
  withdrawInvitation, MAX_MEMBERS, type Group,
} from "../../../packages/conversation/src/index.ts";
import { testDatabaseUrl } from "../../../packages/ledger/test/url.ts";

const ADMIN_URL = testDatabaseUrl();
const database = `sync_conv_test_${randomBytes(6).toString("hex")}`;
const testUrl = Object.assign(new URL(ADMIN_URL), { pathname: `/${database}` }).toString();
const admin = createPool(ADMIN_URL, 1);
const pool = createPool(testUrl, 12);

beforeAll(async () => {
  await admin.query(`CREATE DATABASE ${database}`);
  for (const file of ["0001_init.sql", "0002_api.sql", "0016_people.sql", "0017_people_limits.sql", "0018_hold_count.sql", "0031_group_holds.sql", "0035_leave_and_erase.sql", "0044_account_closing.sql", "0049_private_member.sql"]) {
    await pool.query(readFileSync(new URL(`../../../infra/migrations/${file}`, import.meta.url), "utf8"));
  }
}, 60000);

afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  await admin.end();
}, 60000);

async function user(name = "member"): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, $2, $3)", [id, name, "0".repeat(64)]);
  return id;
}

async function setup(): Promise<{ owner: string; group: Group }> {
  const owner = await user("owner");
  return { owner, group: await createGroup(pool, owner, { name: "savings" }) };
}

/** Both ask, so they are contacts at once. */
async function contact(a: string, b: string): Promise<string> {
  await sendRequest(pool, a, b);
  await sendRequest(pool, b, a);
  return b;
}

async function invite(owner: string, group: Group, person: string): Promise<string> {
  return (await inviteToGroup(pool, owner, group.id, person)).invitationId;
}

async function join(owner: string, group: Group): Promise<string> {
  const member = await contact(owner, await user());
  await acceptGroupInvitation(pool, member, await invite(owner, group, member));
  return member;
}

const code = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(() => "ALLOWED", (error: { code?: string }) => error.code ?? String(error));

const seqs = async (userId: string, groupId: string): Promise<number[]> =>
  (await readEvents(pool, userId, groupId, { limit: 500 })).events.map((e) => Number(e.seq));

describe("P03-T01 tenant isolation", () => {
  it("P03-T01 wrong group: an invitation only ever joins the group it is bound to", async () => {
    const a = await setup();
    const b = await setup();
    const guest = await contact(a.owner, await user());
    await contact(b.owner, guest);
    const id = await invite(a.owner, a.group, guest);
    expect(await acceptGroupInvitation(pool, guest, id)).toEqual({ groupId: a.group.id });
    expect(await code(getGroup(pool, guest, b.group.id))).toBe("GROUP_NOT_FOUND");
    expect((await listGroups(pool, guest)).map((g) => g.id)).toEqual([a.group.id]);
  });

  it("P03-T01 withdrawn invitation is refused, and only the creator can invite or withdraw", async () => {
    const { owner, group } = await setup();
    const member = await join(owner, group);
    const outsider = await contact(owner, await user());
    await contact(member, outsider);
    const id = await invite(owner, group, outsider);
    expect(await code(inviteToGroup(pool, member, group.id, outsider))).toBe("GROUP_NOT_FOUND");
    expect(await code(withdrawInvitation(pool, member, group.id, id))).toBe("GROUP_NOT_FOUND");
    const other = await setup();
    expect(await code(withdrawInvitation(pool, other.owner, other.group.id, id))).toBe("RESOURCE_NOT_FOUND");
    await withdrawInvitation(pool, owner, group.id, id);
    expect(await code(acceptGroupInvitation(pool, outsider, id))).toBe("RESOURCE_NOT_FOUND");
  });

  it("P03-T01 expired invite link is refused, and so is a revoked one", async () => {
    const owner = await user();
    const guest = await user();
    const expired = await createInviteLink(pool, owner);
    await pool.query("UPDATE invite_links SET expires_at = now() - interval '1 second' WHERE owner = $1", [owner]);
    expect(await code(requestByInviteLink(pool, guest, expired.token))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(openInviteLink(pool, null, expired.token))).toBe("RESOURCE_NOT_FOUND");
    const revoked = await createInviteLink(pool, owner);
    await revokeInviteLink(pool, owner);
    expect(await code(requestByInviteLink(pool, guest, revoked.token))).toBe("RESOURCE_NOT_FOUND");
    expect((await pool.query("SELECT 1 FROM contact_requests WHERE sender = $1", [guest])).rowCount).toBe(0);
  });

  it("P03-T01 reused invitation joins nobody again, and a link token is stored only as a hash", async () => {
    const { owner, group } = await setup();
    const first = await contact(owner, await user());
    const second = await contact(owner, await user());
    const id = await invite(owner, group, first);
    expect(await code(acceptGroupInvitation(pool, owner, id))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(acceptGroupInvitation(pool, second, id))).toBe("RESOURCE_NOT_FOUND");
    await acceptGroupInvitation(pool, first, id);
    expect(await code(acceptGroupInvitation(pool, second, id))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(invite(owner, group, first))).toBe("ALREADY_MEMBER");
    // Once out of the group, the used invitation does not let them back in.
    await pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [group.id, first]);
    expect(await code(acceptGroupInvitation(pool, first, id))).toBe("RESOURCE_NOT_FOUND");

    const link = await createInviteLink(pool, owner);
    const stored = await pool.query("SELECT token_hash, row_to_json(invite_links)::text AS row FROM invite_links WHERE owner = $1", [owner]);
    expect(stored.rows[0].token_hash).toBe(createHash("sha256").update(link.token).digest("hex"));
    expect(stored.rows[0].row).not.toContain(link.token);
  });

  it("P03-T01 guessed tokens and group IDs leak nothing", async () => {
    const { owner, group } = await setup();
    await postMessage(pool, owner, group.id, { clientKey: "1", text: "private" });
    const outsider = await user();
    for (const token of [randomBytes(32).toString("base64url"), "guess", "' OR 1=1 --"]) {
      expect(await code(requestByInviteLink(pool, outsider, token))).toBe("RESOURCE_NOT_FOUND");
      expect(await code(acceptGroupInvitation(pool, outsider, token))).toBe("RESOURCE_NOT_FOUND");
    }
    // The same refusal for a real group, a missing group and a malformed ID.
    for (const id of [group.id, randomUUID(), "not-a-uuid"]) {
      expect(await code(getGroup(pool, outsider, id))).toBe("GROUP_NOT_FOUND");
      expect(await code(listMembers(pool, outsider, id))).toBe("GROUP_NOT_FOUND");
      expect(await code(readEvents(pool, outsider, id))).toBe("GROUP_NOT_FOUND");
      expect(await code(postMessage(pool, outsider, id, { clientKey: "x", text: "hi" }))).toBe("GROUP_NOT_FOUND");
      expect(await code(appendEvent(pool, outsider, id, { kind: "RISK_ALERT", payload: {} }))).toBe("GROUP_NOT_FOUND");
      expect(await code(inviteToGroup(pool, outsider, id, owner))).toBe("GROUP_NOT_FOUND");
      const hub = createEventHub(pool);
      expect(await code(hub.subscribe(outsider, id).next())).toBe("GROUP_NOT_FOUND");
      await hub.close();
    }
    expect(await seqs(owner, group.id)).toEqual([1, 2]);
  });

  it("P03-T01 a member who left loses access, including an open stream", async () => {
    const { owner, group } = await setup();
    const member = await join(owner, group);
    const hub = createEventHub(pool, { pollMs: 50 });
    const stream = hub.subscribe(member, group.id);
    expect((await stream.next()).value).toMatchObject({ seq: "1" });
    expect((await stream.next()).value).toMatchObject({ seq: "2" });
    await pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [group.id, member]);
    expect(await code(stream.next())).toBe("GROUP_NOT_FOUND");
    expect(await code(readEvents(pool, member, group.id))).toBe("GROUP_NOT_FOUND");
    await hub.close();
  });
});

describe("messages, sequence numbers and replay", () => {
  it("gives concurrent writers gapless, unique sequence numbers per group", async () => {
    const a = await setup();
    const b = await setup();
    const member = await join(a.owner, a.group);
    const writes = Array.from({ length: 60 }, (_, i) => {
      const [who, group] = i % 3 === 0 ? [b.owner, b.group] : [i % 3 === 1 ? a.owner : member, a.group];
      return postMessage(pool, who, group.id, { clientKey: `k${i}`, text: `m${i}` });
    });
    await Promise.all(writes);
    expect(await seqs(a.owner, a.group.id)).toEqual(Array.from({ length: 42 }, (_, i) => i + 1));
    expect(await seqs(b.owner, b.group.id)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
  });

  it("is idempotent per client key under concurrency and uses no extra sequence number", async () => {
    const { owner, group } = await setup();
    const same = await Promise.all(Array.from({ length: 10 }, () => postMessage(pool, owner, group.id, { clientKey: "once", text: "hi" })));
    expect(new Set(same.map((e) => e.id)).size).toBe(1);
    expect(await code(postMessage(pool, owner, group.id, { clientKey: "once", text: "different" }))).toBe("IDEMPOTENCY_CONFLICT");
    expect((await postMessage(pool, owner, group.id, { clientKey: "next", text: "hi" })).seq).toBe("3");
    expect(await seqs(owner, group.id)).toEqual([1, 2, 3]);
  });

  it("replays from a cursor in pages", async () => {
    const { owner, group } = await setup();
    for (let i = 0; i < 4; i++) await postMessage(pool, owner, group.id, { clientKey: `${i}`, text: `${i}` });
    const first = await readEvents(pool, owner, group.id, { limit: 3 });
    const rest = await readEvents(pool, owner, group.id, { after: first.cursor });
    expect([...first.events, ...rest.events].map((e) => e.seq)).toEqual(["1", "2", "3", "4", "5"]);
    expect(await readEvents(pool, owner, group.id, { after: rest.cursor })).toEqual({ events: [], cursor: "5" });
    expect(await code(readEvents(pool, owner, group.id, { after: "-1" }))).toBe("CURSOR_INVALID");
    expect(first.events[1]).toMatchObject({ schemaVersion: 1, groupId: group.id, actor: owner, kind: "MESSAGE", payload: { text: "0" }, visibility: "GROUP" });
  });

  it("streams replay then live events in order, and stops on abort", async () => {
    const { owner, group } = await setup();
    // A long poll interval, so live delivery must come from the notification.
    const hub = createEventHub(pool, { pollMs: 10000 });
    const abort = new AbortController();
    const seen: string[] = [];
    const reading = (async () => {
      for await (const event of hub.subscribe(owner, group.id, { after: "0", signal: abort.signal })) {
        seen.push(event.seq);
        if (seen.length === 11) abort.abort();
      }
    })();
    await Promise.all(Array.from({ length: 10 }, (_, i) => postMessage(pool, owner, group.id, { clientKey: `s${i}`, text: "x" })));
    await reading;
    expect(seen).toEqual(Array.from({ length: 11 }, (_, i) => String(i + 1)));
    await hub.close();
  }, 8000);

  it("keeps events immutable", async () => {
    const { owner, group } = await setup();
    await expect(pool.query("DELETE FROM chat_events WHERE group_id = $1", [group.id])).rejects.toThrow("immutable");
    expect(await seqs(owner, group.id)).toEqual([1]);
  });
});

describe("invitation concurrency", () => {
  it("P03-T01 concurrent acceptance of one invitation admits exactly the invited user, once", async () => {
    const { owner, group } = await setup();
    const guest = await contact(owner, await user());
    const strangers = await Promise.all(Array.from({ length: 7 }, () => user()));
    const id = await invite(owner, group, guest);
    const results = await Promise.all([guest, guest, guest, ...strangers].map((g) => code(acceptGroupInvitation(pool, g, id))));
    expect(results.filter((r) => r === "ALLOWED")).toHaveLength(3);
    expect(results.filter((r) => r === "RESOURCE_NOT_FOUND")).toHaveLength(7);
    expect(await listMembers(pool, owner, group.id)).toHaveLength(2);
    expect(await seqs(owner, group.id)).toEqual([1, 2]);
  });

  it("holds the member limit when the last seat is contested", async () => {
    const { owner, group } = await setup();
    for (let i = 1; i < MAX_MEMBERS - 1; i++) await join(owner, group);
    const contenders: { id: string; invitation: string }[] = [];
    for (let i = 0; i < 4; i++) {
      const id = await contact(owner, await user());
      contenders.push({ id, invitation: await invite(owner, group, id) });
    }
    const results = await Promise.all(contenders.map((c) => code(acceptGroupInvitation(pool, c.id, c.invitation))));
    expect(results.sort()).toEqual(["ALLOWED", "GROUP_FULL", "GROUP_FULL", "GROUP_FULL"]);
    expect(await listMembers(pool, owner, group.id)).toHaveLength(MAX_MEMBERS);
  });
});

describe("groups shared with a contact", () => {
  const shared = async (viewer: string, person: string) =>
    (await listPeople(pool, viewer)).contacts.find((c) => c.userId === person)?.sharedGroups;
  const leave = (groupId: string, userId: string) =>
    pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [groupId, userId]);

  it("names a group only while both are active members of it", async () => {
    const { owner, group } = await setup();
    const member = await join(owner, group);
    const since = (await listPeople(pool, owner)).contacts.find((c) => c.userId === member)!.since;
    expect(Number.isNaN(Date.parse(since!))).toBe(false);
    expect(await shared(owner, member)).toEqual([{ id: group.id, name: "savings" }]);
    expect(await shared(member, owner)).toEqual([{ id: group.id, name: "savings" }]);

    await leave(group.id, member);
    expect(await shared(owner, member), "the contact left").toEqual([]);
    expect(await shared(member, owner), "the viewer left").toEqual([]);
  });

  it("never names a group the viewer is not in", async () => {
    const { owner, group } = await setup();
    const member = await join(owner, group);
    const viewer = await contact(member, await user("viewer"));
    expect(await shared(viewer, member)).toEqual([]);
    expect(JSON.stringify(await listPeople(pool, viewer))).not.toContain(group.id);
    // A group of the contact's own, which the owner has nothing to do with.
    const theirs = await createGroup(pool, member, { name: "private" });
    expect(await shared(owner, member)).toEqual([{ id: group.id, name: "savings" }]);
    expect(JSON.stringify(await listPeople(pool, owner))).not.toContain(theirs.id);
  });

  it("says nothing about someone removed from the contacts, though they share a group", async () => {
    const { owner, group } = await setup();
    const member = await join(owner, group);
    await removeContact(pool, owner, member);
    expect(await shared(owner, member)).toBeUndefined();
    expect((await listPeople(pool, owner)).contacts).toEqual([]);
    expect(JSON.stringify((await listPeople(pool, owner)).chats)).not.toContain(group.id);
  });
});
