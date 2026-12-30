/** "What Sync remembers": who may see and do what with a wish, forgetting and its way back, leaving, and the AI off. */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { operate } from "../../../apps/api/src/assistant/operator.ts";
import { createAccess } from "../../../packages/assistant/src/postgres/index.ts";
import { createWorld, startApi, type Api, type Person, type World } from "./support.ts";

let world: World;
let api: Api | undefined;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });
afterEach(async () => {
  await api?.close();
  api = undefined;
  await world.db.pool.query("DELETE FROM ai_wishes; DELETE FROM ai_erasures; DELETE FROM api_idempotency");
  await world.db.pool.query("UPDATE memberships SET status = 'ACTIVE' WHERE group_id = $1 AND user_id = ANY($2::uuid[])", [world.group, [world.id.A, world.id.B]]);
  const access = createAccess(world.db.pool);
  await access.setEverything(true);
  for (const p of ["A", "B"] as const) {
    await access.setPerson(world.id[p], true, 2);
    await access.setGroup(world.id[p], world.group, true);
    await access.giveConsent(world.id[p], world.group, 1);
  }
});

const rows = async <T extends object>(sql: string, values: unknown[] = []) => (await world.db.pool.query<T>(sql, values)).rows;
const count = async () => (await rows("SELECT 1 FROM ai_wishes")).length;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (look: () => Promise<boolean>) => {
  for (let i = 0; i < 120 && !await look(); i++) await pause(25);
  expect(await look()).toBe(true);
};
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
/** Different words each time, with no figure in them. */
const words = (i: number) => `I like plan ${LETTERS[i % 26]}${LETTERS[Math.floor(i / 26)]} best`;

const add = (who: Person, text: string, groupId: string | null = world.group, key?: string) =>
  api!.call(who, "POST", "/v1/assistant/wishes", { groupId, topic: "GOAL", words: text }, key);
const added = async (who: Person, text: string, groupId: string | null = world.group): Promise<string> => {
  const reply = await add(who, text, groupId);
  expect(reply.body).toMatchObject({ ok: true, reason: null });
  return reply.body.id as string;
};
const keep = (who: Person, id: string) => api!.call(who, "POST", `/v1/assistant/wishes/${id}/keep`, {});
const change = (who: Person, id: string, revision: number, text: string) => api!.call(who, "PUT", `/v1/assistant/wishes/${id}`, { revision, words: text });
const forget = (who: Person, id: string) => api!.call(who, "DELETE", `/v1/assistant/wishes/${id}`);
const undo = (who: Person, id: string) => api!.call(who, "POST", `/v1/assistant/wishes/${id}/undo`, {});
type Shown = { id: string; words: string | null; state: string; revision: number; until: string; readable: boolean; owner: { id: string; name: string }; group: { id: string; name: string } | null };
const mine = async (who: Person): Promise<Shown[]> => (await api!.call(who, "GET", "/v1/assistant/wishes")).body.wishes;
const theirs = async (who: Person): Promise<Shown[]> => (await api!.call(who, "GET", `/v1/groups/${world.group}/assistant/wishes`)).body.wishes;
const usable = async (id: string) => (await rows("SELECT 1 FROM ai_usable_wishes WHERE id = $1", [id])).length === 1;

/** A suggestion as the model would leave one: words of the owner's own message. */
async function suggested(who: Person, text = "I want a quiet trip"): Promise<string> {
  const said = await api!.say(who, text);
  const id = randomUUID();
  await world.db.pool.query(
    `INSERT INTO ai_wishes (id, audience, group_id, owner_user_id, topic, state, written_by, body, source_event, expires_at)
     VALUES ($1, 'GROUP', $2, $3, 'GOAL', 'SUGGESTED', 'MODEL', $4, $5, now() + interval '7 days')`,
    [id, world.group, world.id[who], text, said.body.id]);
  return id;
}

describe("the lists", () => {
  it("show my own wishes, private and in groups, and a group the confirmed ones with whose they are", async () => {
    api = await startApi(world);
    const own = await added("A", "I hope to sail one day", null);
    const shared = await added("A", "I would rather be careful");
    const other = await added("B", "I like to decide slowly");
    expect(await mine("A")).toMatchObject([
      { id: own, group: null, words: "I hope to sail one day", state: "CONFIRMED", revision: 1, readable: true },
      { id: shared, group: { id: world.group, name: "G" }, words: "I would rather be careful", readable: true },
    ]);
    const [first] = await mine("A");
    expect(Date.parse(first!.until) - Date.now()).toBeGreaterThan(179 * 86_400_000);
    expect((await theirs("B")).map((w) => [w.id, w.owner.id, w.owner.name])).toEqual([[shared, world.id.A, "Person A"], [other, world.id.B, "Person B"]]);
    expect((await mine("B")).map((w) => w.id)).toEqual([other]);
    expect(await mine("X")).toEqual([]);
  });

  it("show a suggestion to its owner only, until the owner says yes", async () => {
    api = await startApi(world);
    const id = await suggested("A");
    expect(await theirs("A")).toMatchObject([{ id, state: "SUGGESTED", readable: false }]);
    expect(await theirs("B")).toEqual([]);
    expect(await usable(id)).toBe(false);
    expect((await keep("A", id)).body).toMatchObject({ ok: true });
    expect(await theirs("B")).toMatchObject([{ id, state: "CONFIRMED", readable: true }]);
  });

  it("says why each wish is not given to the AI, using a neutral code for safety", async () => {
    api = await startApi(world);
    const groupWish = await added("A", "I prefer calm plans");
    const privateWish = await added("A", "I prefer quiet goals", null);
    const fromMsg = await suggested("A", "I want a slow pace");
    expect((await keep("A", fromMsg)).body.ok).toBe(true);
    const unsuggested = await suggested("A", "I like green hills");
    const heldWish = await added("A", "I want to kill myself");

    // Initially the calm wishes are readable; the suggestion is not confirmed; the held wish has a neutral code.
    const byId = async () => new Map((await mine("A")).map((w) => [w.id, w as Shown & { unreadableReason: string | null }]));
    let list = await byId();
    expect(list.get(groupWish)?.unreadableReason).toBeNull();
    expect(list.get(privateWish)?.unreadableReason).toBeNull();
    expect(list.get(unsuggested)?.unreadableReason).toBe("NOT_CONFIRMED");
    expect(list.get(heldWish)?.readable).toBe(false);
    expect(list.get(heldWish)?.unreadableReason).toBe("HELD_BACK");
    expect(String(list.get(heldWish)?.unreadableReason)).not.toMatch(/distress|harm|kill|suicid/i);

    // Source blocked.
    const src = (await rows<{ source_event: string }>("SELECT source_event FROM ai_wishes WHERE id = $1", [fromMsg]))[0]!.source_event;
    await world.db.pool.query("INSERT INTO ai_blocked_sources (event_id, cause) VALUES ($1, 'INCIDENT')", [src]);
    list = await byId();
    expect(list.get(fromMsg)?.unreadableReason).toBe("SOURCE_GONE");

    // Own switch off.
    await createAccess(world.db.pool).setPerson(world.id.A, false, null);
    list = await byId();
    expect(list.get(groupWish)?.unreadableReason).toBe("OWN_SWITCH_OFF");
    expect(list.get(privateWish)?.unreadableReason).toBe("OWN_SWITCH_OFF");

    // Switch back on, consent withdrawn -> NO_CONSENT.
    await createAccess(world.db.pool).setPerson(world.id.A, true, 2);
    await createAccess(world.db.pool).withdrawConsent(world.id.A, world.group);
    list = await byId();
    expect(list.get(groupWish)?.unreadableReason).toBe("NO_CONSENT");

    // Consent given again, wish confirmed earlier -> BEFORE_CONSENT.
    await createAccess(world.db.pool).giveConsent(world.id.A, world.group, 3);
    list = await byId();
    expect(list.get(groupWish)?.unreadableReason).toBe("BEFORE_CONSENT");

    // Expired.
    await world.db.pool.query("UPDATE ai_wishes SET expires_at = now() - interval '1 day' WHERE id = $1", [groupWish]);
    list = await byId();
    expect(list.get(groupWish)?.unreadableReason).toBe("EXPIRED");
  });

  it("say when Sync may no longer read a wish, and still let its owner see it", async () => {
    api = await startApi(world);
    const id = await added("A", "I would rather be careful");
    await world.db.pool.query("UPDATE ai_wishes SET expires_at = now() - interval '1 day' WHERE id = $1", [id]);
    expect(await mine("A")).toMatchObject([{ id, readable: false }]);
    expect((await keep("A", id)).body.ok).toBe(true);
    expect(await mine("A")).toMatchObject([{ id, readable: true }]);
  });

  it("are closed to a stranger, to somebody who left and for a group that does not exist alike", async () => {
    api = await startApi(world);
    for (const [who, group] of [["X", world.group], ["C", world.group], ["A", randomUUID()]] as const) {
      const listed = await api.call(who, "GET", `/v1/groups/${group}/assistant/wishes`);
      const written = await add(who, "I like the sea", group);
      expect([listed.status, listed.body.error.code, written.status, written.body.error.code]).toEqual([403, "GROUP_NOT_FOUND", 403, "GROUP_NOT_FOUND"]);
    }
    expect(await count()).toBe(0);
  });
});

describe("only the owner", () => {
  it("may keep, change, forget or take back a wish; another's id and an unknown one read the same", async () => {
    api = await startApi(world);
    const confirmed = await added("A", "I would rather be careful");
    const private_ = await added("A", "I hope to sail one day", null);
    const offered = await suggested("A");
    const unknown = randomUUID();
    for (const id of [confirmed, private_, offered, unknown, "not-an-id"]) {
      for (const who of ["B", "X"] as const) {
        const replies = [await keep(who, id), await change(who, id, 1, "I like something else"), await forget(who, id), await undo(who, id)];
        for (const reply of replies) expect([reply.status, reply.body]).toEqual([200, { ok: false, id: null, reason: "NOT_FOUND" }]);
      }
    }
    expect((await mine("A")).map((w) => [w.words, w.state, w.revision])).toEqual([
      ["I would rather be careful", "CONFIRMED", 1], ["I hope to sail one day", "CONFIRMED", 1], ["I want a quiet trip", "SUGGESTED", 1],
    ]);
  });

  it("may take back only their own forgetting", async () => {
    api = await startApi(world, { off: true });
    const id = await added("A", "I would rather be careful");
    await forget("A", id);
    expect((await undo("B", id)).body.reason).toBe("NOT_FOUND");
    expect(await mine("A")).toEqual([]);
  });
});

describe("changing", () => {
  it("needs the version on screen, so that two devices cannot overwrite each other", async () => {
    api = await startApi(world);
    const id = await added("A", "I would rather be careful");
    expect((await change("A", id, 1, "I would rather be bold")).body).toMatchObject({ ok: true });
    expect((await change("A", id, 1, "I would rather wait")).body).toMatchObject({ ok: false, reason: "CHANGED" });
    expect(await mine("A")).toMatchObject([{ words: "I would rather be bold", revision: 2 }]);
    const both = await Promise.all([change("A", id, 2, "I like the first phone"), change("A", id, 2, "I like the second phone")]);
    expect(both.map((r) => r.body.ok).sort()).toEqual([false, true]);
    expect((await mine("A"))[0]!.revision).toBe(3);
  });

  it.each([
    ["a figure", "Keep half, say 50 of it"], ["a percentage", "at least half % in cash"], ["a link", "see www.example.com"], ["an address", "send to somebody@example"],
    ["a long key", "SABCDEFGHIJKLMNOPQRSTUVWXYZABCDEF"], ["only spaces", "   "],
  ])("keeps no words with %s, on the way in or on a change", async (_what, bad) => {
    api = await startApi(world);
    for (const group of [world.group, null]) {
      const refused = await add("A", bad, group);
      expect(refused.body).toEqual({ ok: false, id: null, reason: "NOT_KEPT" });
    }
    expect(await count()).toBe(0);
    const id = await added("A", "I would rather be careful");
    const reply = await change("A", id, 1, bad);
    expect(reply.body.reason).toBe("NOT_KEPT");
    if (bad.trim() !== "") expect(reply.text).not.toContain(bad);
    expect(await mine("A")).toMatchObject([{ words: "I would rather be careful", revision: 1 }]);
  });

  it("says when words are too long, and refuses what is not the shape", async () => {
    api = await startApi(world);
    expect((await add("A", "long words ".repeat(30))).body.reason).toBe("TOO_LONG");
    expect((await api.call("A", "POST", "/v1/assistant/wishes", { groupId: null, topic: "SALARY", words: "a" })).body.error.code).toBe("REQUEST_INVALID");
    expect((await api.call("A", "POST", "/v1/assistant/wishes", { groupId: null, topic: "GOAL", words: "a", owner: world.id.B })).body.error.code).toBe("REQUEST_INVALID");
    expect(await count()).toBe(0);
  });
});

describe("limits and repeats", () => {
  it("holds a person to twenty wishes in a group and twenty private ones, also through keeping and undo", async () => {
    api = await startApi(world, { off: true });
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push(await added("A", words(i)));
    expect((await add("A", words(20))).body).toEqual({ ok: false, id: null, reason: "TOO_MANY" });
    expect((await add("A", words(21), null)).body.ok).toBe(true);
    expect((await add("B", words(22))).body.ok).toBe(true);

    await forget("A", ids[0]!);
    const newer = await added("A", words(23));
    expect((await undo("A", ids[0]!)).body.reason).toBe("TOO_MANY");
    await forget("A", newer);

    await world.db.pool.query("UPDATE ai_wishes SET expires_at = now() - interval '1 day' WHERE id = $1", [ids[1]]);
    expect((await undo("A", ids[0]!)).body.ok).toBe(true);
    await added("A", words(24));
    expect((await keep("A", ids[1]!)).body.reason).toBe("TOO_MANY");
  });

  it("does a repeated request once, refuses the key for other words, and brings nothing back", async () => {
    api = await startApi(world, { undoMs: 50 });
    const first = await add("A", "I would rather be careful", world.group, "same-key-000001");
    const again = await add("A", "I would rather be careful", world.group, "same-key-000001");
    expect(again.body).toEqual(first.body);
    expect(await count()).toBe(1);
    expect((await add("A", "I would rather be bold", world.group, "same-key-000001")).body.error.code).toBe("IDEMPOTENCY_CONFLICT");
    await forget("A", first.body.id);
    await until(async () => await count() === 0);
    expect((await add("A", "I would rather be careful", world.group, "same-key-000001")).body).toEqual(first.body);
    expect(await count()).toBe(0);
    expect((await api.call("A", "POST", "/v1/assistant/wishes", { groupId: null, topic: "GOAL", words: "a wish" }, "short")).body.error.code)
      .toBe("IDEMPOTENCY_KEY_REQUIRED");
  });

  it("is rate limited like every signed-in call", async () => {
    api = await startApi(world, { accountLimit: 2 });
    const replies = [await add("A", words(1)), await add("A", words(2)), await add("A", words(3))];
    expect(replies.map((r) => r.status)).toEqual([200, 200, 429]);
  });
});

// Without the AI: its own erasing at start would take a waiting wish early.
describe("forgetting", () => {
  it("takes a wish out of use at once, and undo brings it back as it was", async () => {
    api = await startApi(world, { off: true });
    const id = await added("A", "I would rather be careful");
    const offered = await suggested("A");
    const before = await mine("A");
    for (const each of [id, offered]) expect((await forget("A", each)).body.ok).toBe(true);
    expect(await mine("A")).toEqual([]);
    expect(await theirs("B")).toEqual([]);
    expect(await usable(id)).toBe(false);
    for (const reply of [await keep("A", id), await change("A", id, 1, "I like the sea"), await forget("A", id), await keep("A", offered)]) {
      expect(reply.body.reason).toBe("NOT_FOUND");
    }
    for (const each of [id, offered]) expect((await undo("A", each)).body.ok).toBe(true);
    expect(await mine("A")).toEqual(before);
    expect((await undo("A", id)).body.reason).toBe("NOT_FOUND");
  });

  it("erases it shortly after, without the page doing anything more, and records the id alone", async () => {
    api = await startApi(world, { off: true, undoMs: 100 });
    const id = await added("A", "I hope to sail one day", null);
    await forget("A", id);
    await until(async () => await count() === 0);
    expect(await rows("SELECT table_name, row_id, cause FROM ai_erasures")).toEqual([{ table_name: "ai_wishes", row_id: id, cause: "PERSON" }]);
    expect((await undo("A", id)).body.reason).toBe("NOT_FOUND");
  });

  it("leaves nothing behind when the server stops, or died, before the wait was over", async () => {
    api = await startApi(world, { off: true });
    await forget("A", await added("A", "I would rather be careful"));
    await api.close();
    expect(await count()).toBe(0);
    // As a process that died would have left them.
    api = await startApi(world, { off: true });
    const id = await added("A", "I would rather be bold");
    const offered = await suggested("A");
    await world.db.pool.query("UPDATE ai_wishes SET expires_at = 'epoch' WHERE id = ANY($1::uuid[])", [[id, offered]]);
    await api.close();
    api = await startApi(world, { off: true });
    api.memory.start();
    await until(async () => await count() === 0);
  });

  it("forgets everything of one person at once and nothing of another's", async () => {
    api = await startApi(world, { off: true });
    await added("A", "I would rather be careful");
    await added("A", "I hope to sail one day", null);
    const other = await added("B", "I like to decide slowly");
    expect((await api.call("A", "DELETE", "/v1/assistant/memory")).body.ok).toBe(true);
    expect(await rows("SELECT id FROM ai_wishes")).toEqual([{ id: other }]);
  });
});

describe("with the AI off", () => {
  it("lists, adds, changes and forgets as before, whoever switched it off", async () => {
    api = await startApi(world);
    const id = await added("A", "I would rather be careful");
    await operate({ pool: world.db.pool }, ["off"]);
    await api.call("B", "PUT", `/v1/groups/${world.group}/assistant`, { on: false });
    await api.call("A", "PUT", "/v1/assistant/me", { on: false });
    expect((await theirs("B")).map((w) => w.id)).toEqual([id]);
    expect((await change("A", id, 1, "I would rather be bold")).body.ok).toBe(true);
    await added("A", "I hope to sail one day", null);
    expect((await forget("A", id)).body.ok).toBe(true);
    expect((await api.call("A", "DELETE", "/v1/assistant/memory")).body.ok).toBe(true);
    await api.close();
    api = undefined;
    expect(await count()).toBe(0);
  });

  it("works where the API runs without the AI at all", async () => {
    api = await startApi(world);
    await api.say("B", "Something to quote");
    const asked = await api.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question: "what was said?" });
    await api.ended(asked.body.turn.id);
    await api.close();

    api = await startApi(world, { off: true, undoMs: 50 });
    expect((await api.call("A", "GET", "/v1/assistant")).status).toBe(404);
    const id = await added("A", "I hope to sail one day", null);
    expect(await mine("A")).toMatchObject([{ id, words: "I hope to sail one day" }]);
    await forget("A", id);
    await until(async () => await count() === 0);
    expect((await api.call("A", "DELETE", `/v1/assistant/turns/${asked.body.turn.id}`)).body.ok).toBe(true);
    expect((await rows("SELECT question, answer FROM ai_turns WHERE id = $1", [asked.body.turn.id]))[0]).toEqual({ question: null, answer: null });
    await added("A", "I would rather be careful");
    expect((await api.call("B", "POST", `/v1/groups/${world.group}/leave`, {})).status).toBe(200);
  });
});

describe("leaving", () => {
  it("takes that group's wishes from every list and from the database, and whoever comes back starts empty", async () => {
    api = await startApi(world);
    const private_ = await added("B", "I hope to sail one day", null);
    const shared = await added("B", "I like to decide slowly");
    const stays = await added("A", "I would rather be careful");
    expect((await api.call("B", "POST", `/v1/groups/${world.group}/leave`, {})).status).toBe(200);
    expect((await api.call("B", "GET", `/v1/groups/${world.group}/assistant/wishes`)).body.error.code).toBe("GROUP_NOT_FOUND");
    expect((await mine("B")).map((w) => w.id)).toEqual([private_]);
    expect((await theirs("A")).map((w) => w.id)).toEqual([stays]);
    for (const reply of [await keep("B", shared), await change("B", shared, 1, "I like the sea")]) expect(reply.body.reason).toBe("NOT_FOUND");
    await until(async () => (await rows("SELECT 1 FROM ai_wishes WHERE id = $1", [shared])).length === 0);
    await world.db.pool.query("UPDATE memberships SET status = 'ACTIVE', joined_at = now() WHERE group_id = $1 AND user_id = $2", [world.group, world.id.B]);
    expect((await theirs("B")).map((w) => w.id)).toEqual([stays]);
  });

  it("shows and changes nothing older than the return, also before the erasing has run", async () => {
    api = await startApi(world, { off: true });
    const id = await added("B", "I like to decide slowly");
    const gone = await added("B", "I like the sea");
    await forget("B", gone);
    // Left and came back without anything having been erased.
    await world.db.pool.query("UPDATE memberships SET status = 'ACTIVE', joined_at = now() + interval '1 second' WHERE group_id = $1 AND user_id = $2", [world.group, world.id.B]);
    expect(await theirs("A")).toEqual([]);
    expect(await theirs("B")).toEqual([]);
    expect(await mine("B")).toEqual([]);
    for (const reply of [await keep("B", id), await change("B", id, 1, "I like the hills"), await undo("B", gone)]) {
      expect(reply.body.reason).toBe("NOT_FOUND");
    }
    await world.db.pool.query("UPDATE memberships SET joined_at = now() - interval '20 days' WHERE group_id = $1 AND user_id = $2", [world.group, world.id.B]);
  });

  it("in the middle of a change leaves nothing of the leaver's", async () => {
    api = await startApi(world);
    const id = await added("B", "I like to decide slowly");
    const [changed, left] = await Promise.all([change("B", id, 1, "I like the sea"), api.call("B", "POST", `/v1/groups/${world.group}/leave`, {})]);
    expect([changed.status, left.status].every((s) => s === 200 || s === 403)).toBe(true);
    await until(async () => await count() === 0);
  });
});

/** Reads a live stream until the function returned is called, which gives the memory frames that came. */
async function listen(who: Person, path: string) {
  const abort = new AbortController();
  const response = await fetch(`${api!.base}${path}`, { headers: { accept: "text/event-stream", cookie: `sync_session=token-of-person-${who}-0123456789` }, signal: abort.signal });
  let seen = "";
  const reader = response.body!.getReader();
  const reading = (async () => {
    for (let part = await reader.read(); !part.done; part = await reader.read()) seen += Buffer.from(part.value).toString("utf8");
  })().catch(() => {});
  return {
    frames: () => seen.split("\n\n").filter((e) => e.startsWith("event: memory")).map((e) => e.split("data: ")[1]!),
    async stop() { abort.abort(); await reading; },
  };
}

describe("open pages", () => {
  it("are told to read again, without words: the owner for everything, the group for what it can see", async () => {
    api = await startApi(world, { off: true });
    const a = await listen("A", `/v1/groups/${world.group}/events`);
    const b = await listen("B", `/v1/groups/${world.group}/events`);
    const frame = JSON.stringify({ groupId: world.group });
    const privateFrame = JSON.stringify({ groupId: null });
    const step = async (act: () => Promise<unknown>, toA: string[], toB: string[]) => {
      const [had, has] = [a.frames().length, b.frames().length];
      await act();
      await pause(200);
      expect([a.frames().slice(had), b.frames().slice(has)]).toEqual([toA, toB]);
    };
    let id = "";
    await step(async () => { await added("A", "I hope to sail one day", null); }, [privateFrame], []);
    await step(async () => { id = await added("A", "I would rather be careful"); }, [frame], [frame]);
    await step(() => change("A", id, 1, "I would rather be bold"), [frame], [frame]);
    await step(() => forget("A", id), [frame], [frame]);
    await step(() => undo("A", id), [frame], [frame]);
    let offered = "";
    offered = await suggested("A");
    await step(() => forget("A", offered), [frame], []);
    await step(() => keep("B", id), [], []);
    await a.stop();
    await b.stop();
  });
});

describe("words", () => {
  it("of a private wish are sealed, and no wish's words reach a log, a report, the health reply, the operator or a record", async () => {
    api = await startApi(world);
    const private_ = await added("A", "PLANTEDprivate hopes", null);
    const shared = await added("A", "PLANTEDshared hopes");
    await change("A", private_, 1, "PLANTEDchanged hopes");
    await add("A", "PLANTEDrefused 1234");
    await forget("A", shared);
    expect((await rows<{ body: string }>("SELECT body FROM ai_wishes WHERE id = $1", [private_]))[0]!.body).toMatch(/^enc1:/);
    const records = await rows<{ row: string }>(
      "SELECT row_to_json(e)::text AS row FROM ai_erasures e UNION ALL SELECT row_to_json(i)::text FROM api_idempotency i UNION ALL SELECT row_to_json(c)::text FROM chat_events c");
    const places = [
      ...world.capture.logs, ...world.capture.reports, ...records.map((r) => r.row),
      (await api.call(null, "GET", "/v1/assistant/health")).text, await operate({ pool: world.db.pool }, ["status"]),
    ].join();
    expect(places).not.toContain("PLANTED");
  });
});
