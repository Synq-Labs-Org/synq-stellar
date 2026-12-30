/** What changes while a turn runs, who may see what, and what never leaves where it is. */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { operate } from "../../../apps/api/src/assistant/operator.ts";
import { createAccess } from "../../../packages/assistant/src/postgres/index.ts";
import { available, good, uses } from "./claude.ts";
import { createWorld, KEY, startApi, TEXT_KEYS, type Api, type World } from "./support.ts";

let world: World;
let api: Api | undefined;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });
afterEach(async () => { await api?.close(); api = undefined; world.claude.script([]); await world.db.pool.query("DELETE FROM ai_calls"); });

const rows = async <T extends object>(sql: string, values: unknown[] = []) => (await world.db.pool.query<T>(sql, values)).rows;
const state = async (turnId: string) => (await rows<{ state: string; reason: string | null; answer: string | null; question: string | null }>(
  "SELECT state, reason, answer, question FROM ai_turns WHERE id = $1", [turnId]))[0]!;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Gives back the rights a test took away. */
async function restore() {
  const access = createAccess(world.db.pool);
  await access.setEverything(true);
  await world.db.pool.query("UPDATE memberships SET status = 'ACTIVE' WHERE group_id = $1 AND user_id = ANY($2::uuid[])", [world.group, [world.id.A, world.id.B]]);
  for (const p of ["A", "B"] as const) {
    await access.setPerson(world.id[p], true, 2);
    await access.setGroup(world.id[p], world.group, true);
    await access.giveConsent(world.id[p], world.group, 1);
  }
}

describe("while the turn runs", () => {
  const changes: [string, (api: Api, messageId: string) => Promise<unknown>][] = [
    ["the asker takes their yes back", (api) => api.call("A", "DELETE", `/v1/groups/${world.group}/assistant/consent`)],
    ["a member whose words it read takes their yes back", (api) => api.call("B", "DELETE", `/v1/groups/${world.group}/assistant/consent`)],
    ["the asker leaves", () => world.db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [world.group, world.id.A])],
    ["a member switches Sync off for the group", (api) => api.call("B", "PUT", `/v1/groups/${world.group}/assistant`, { on: false })],
    ["the operator switches everything off", () => operate({ pool: world.db.pool }, ["off"])],
    ["the question is erased", (api, messageId) => api.call("A", "DELETE", `/v1/groups/${world.group}/messages/${messageId}`)],
    ["a message it read is erased", async (api) => api.call("B", "DELETE", `/v1/groups/${world.group}/messages/${(await rows<{ ref: string }>(
      "SELECT r.ref FROM ai_turn_reads r JOIN ai_turns t ON t.id = r.turn_id JOIN chat_events e ON e.id = r.ref WHERE t.state = 'RUNNING' AND r.kind = 'MESSAGE' AND e.actor = $1", [world.id.B]))[0]!.ref}`)],
    ["the operator blocks a message it read", async () => operate({ pool: world.db.pool }, ["block", (await rows<{ ref: string }>(
      "SELECT r.ref FROM ai_turn_reads r JOIN ai_turns t ON t.id = r.turn_id JOIN chat_events e ON e.id = r.ref WHERE t.state = 'RUNNING' AND r.kind = 'MESSAGE' AND e.actor = $1", [world.id.B]))[0]!.ref])],
    ["the asker presses stop", async (api) => api.call("A", "POST", `/v1/assistant/turns/${(await rows<{ id: string }>("SELECT id FROM ai_turns WHERE state = 'RUNNING'"))[0]!.id}/stop`)],
  ];

  it.each(changes)("nothing is shown and nothing more is sent when %s", async (_name, change) => {
    api = await startApi(world);
    await api.say("B", "Something to read");
    // The first reply asks for a tool, so that there would be a second request.
    const held = world.claude.held(uses(available));
    world.claude.script([held.behaviour]);
    const { turnId, messageId } = await api.asks("A");
    await held.arrived;
    expect([undefined, 200]).toContain(((await change(api, messageId)) as { status?: number } | undefined)?.status);
    held.release();
    const end = await api.ended(turnId);
    await pause(200);
    expect(end.state).not.toBe("DONE");
    expect(end.answer).toBeNull();
    expect(world.claude.asked).toHaveLength(1);
    await restore();
  });

  it("an answer is not shown when a right goes away after the last request", async () => {
    api = await startApi(world);
    const held = world.claude.held(good);
    world.claude.script([held.behaviour]);
    await api.say("B", "Something to quote");
    const { turnId } = await api.asks("A");
    await held.arrived;
    await api.call("B", "DELETE", `/v1/groups/${world.group}/assistant/consent`);
    held.release();
    expect(await api.ended(turnId)).toMatchObject({ state: "FAILED", reason: "SOURCE_GONE", answer: null });
    await restore();
  });
});

describe("the routes", () => {
  it("answer a stranger, somebody who left and a group that does not exist alike, and an unknown turn with ok", async () => {
    api = await startApi(world);
    const nowhere = randomUUID();
    const tries = (path: (group: string) => [method: "GET" | "PUT" | "POST", path: string, body?: unknown]) => Promise.all(
      ([["X", world.group], ["C", world.group], ["A", nowhere]] as const).map(async ([who, group]) => {
        const reply = await api!.call(who, ...path(group));
        return [reply.status, reply.body.error.code];
      }));
    const paths: ((group: string) => [method: "GET" | "PUT" | "POST", path: string, body?: unknown])[] = [
      (g) => ["GET", `/v1/groups/${g}/assistant`],
      (g) => ["PUT", `/v1/groups/${g}/assistant`, { on: false }],
      (g) => ["PUT", `/v1/groups/${g}/assistant/consent`, { noticeVersion: 1, messageId: null }],
      (g) => ["POST", `/v1/groups/${g}/assistant/catch-up`, { window: "LAST_200" }],
      (g) => ["GET", `/v1/groups/${g}/assistant/turns?messages=${randomUUID()}`],
      (g) => ["GET", `/v1/assistant/turns?groupId=${g}`],
      (g) => ["POST", "/v1/assistant/turns", { groupId: g, question: "what?" }],
    ];
    for (const path of paths) expect(await tries(path)).toEqual(Array(3).fill([403, "GROUP_NOT_FOUND"]));

    await api.say("B", "Something to quote");
    const { turnId } = await api.asks("A");
    await api.ended(turnId);
    for (const id of [turnId, nowhere]) {
      for (const [method, path] of [["POST", "stop"], ["POST", "wrong"], ["DELETE", ""]] as const) {
        const reply = await api.call("X", method, `/v1/assistant/turns/${id}${path ? `/${path}` : ""}`, method === "POST" ? {} : undefined);
        expect(reply.body).toEqual({ ok: true, reason: null, sentence: null });
      }
      // A pressed option says the same of a real answer and of none.
      const pressed = await api.call("X", "POST", `/v1/assistant/turns/${id}/options/k_bcdfghjk_b.1`, {});
      expect(pressed.body).toEqual({ ok: false, reason: "NOT_OFFERED", sentence: "This is not offered here yet." });
      expect((await api.call(null, "POST", `/v1/assistant/turns/${id}/options/k_bcdfghjk_b.1`, {})).status).toBe(401);
    }
    expect((await state(turnId)).answer).not.toBeNull();
    expect((await rows("SELECT wrong_by FROM ai_turns WHERE id = $1", [turnId]))[0]).toEqual({ wrong_by: null });
  });

  it("need a session, the page's own origin, a key and a strict body", async () => {
    api = await startApi(world);
    expect((await api.call(null, "GET", "/v1/assistant")).status).toBe(401);
    expect((await api.call("A", "PUT", "/v1/assistant/me", { on: true, noticeVersion: 2, extra: 1 })).body.error.code).toBe("REQUEST_INVALID");
    expect((await api.call("A", "PUT", "/v1/assistant/me", { on: false }, "short")).body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    const elsewhere = await fetch(`${api.base}/v1/assistant/me`, { method: "PUT", headers: { cookie: "sync_session=token-of-person-A-0123456789", origin: "http://evil.example", "content-type": "application/json" }, body: "{}" });
    expect(elsewhere.status).toBe(403);
  });

  it("take a yes for a question, tell the standing, and need the notice that is in force", async () => {
    api = await startApi(world);
    await api.call("A", "DELETE", `/v1/groups/${world.group}/assistant/consent`);
    const first = await api.say("A", "@sync what did I miss?");
    await pause(150);
    expect(await api.turnFor(first.body.id)).toBeUndefined();
    const standing = await api.call("A", "GET", `/v1/groups/${world.group}/assistant`);
    expect(standing.body).toMatchObject({ available: true, me: { on: true }, group: { allowed: true, on: true, consented: false }, notice: { version: 3 } });
    expect((await api.call("A", "PUT", `/v1/groups/${world.group}/assistant/consent`, { noticeVersion: 2, messageId: first.body.id })).body.ok).toBe(false);
    expect((await api.call("A", "PUT", `/v1/groups/${world.group}/assistant/consent`, { noticeVersion: 3, messageId: first.body.id })).body.ok).toBe(true);
    await pause(100);
    expect((await api.turnFor(first.body.id))?.state).toBeDefined();
    expect((await api.call("A", "PUT", "/v1/assistant/me", { on: true })).body).toMatchObject({ ok: false });
  });

  it("answer a private question and a catch up to the asker alone, sealed in the database", async () => {
    api = await startApi(world);
    await api.say("B", "The planted group words");
    const asked = await api.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question: "my-own-secret-wondering?" }, "private-key-0001");
    const again = await api.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question: "my-own-secret-wondering?" }, "private-key-0001");
    expect(again.body.turn.id).toBe(asked.body.turn.id);
    await api.ended(asked.body.turn.id);
    const caught = await api.call("A", "POST", `/v1/groups/${world.group}/assistant/catch-up`, { window: "LAST_200" });
    expect(await api.ended(caught.body.turn.id)).toMatchObject({ state: "DONE" });
    const kept = await state(asked.body.turn.id);
    expect(kept.question).toMatch(/^enc1:/);
    expect(kept.answer).toMatch(/^enc1:/);
    const mine = await api.call("A", "GET", `/v1/assistant/turns?groupId=${world.group}`);
    expect(mine.body.turns.map((t: { kind: string }) => t.kind).sort()).toEqual(["CATCH_UP", "PRIVATE"]);
    expect(mine.body.turns.find((t: { kind: string }) => t.kind === "PRIVATE")).toMatchObject({ question: "my-own-secret-wondering?", state: "DONE" });
    expect(mine.body.turns.find((t: { kind: string }) => t.kind === "CATCH_UP").answer.catchUp.read).toBeGreaterThan(0);
    expect((await api.call("B", "GET", `/v1/assistant/turns?groupId=${world.group}`)).body.turns).toEqual([]);

    await api.call("A", "DELETE", `/v1/assistant/turns/${asked.body.turn.id}`);
    expect(await state(asked.body.turn.id)).toMatchObject({ question: null, answer: null });
    await api.call("A", "DELETE", "/v1/assistant/memory");
    expect(await rows("SELECT 1 FROM ai_turns WHERE asker = $1 AND answer IS NOT NULL", [world.id.A])).toEqual([]);
  });

  it("say that an answer is wrong, and who said so", async () => {
    api = await startApi(world);
    await api.say("B", "Something to quote");
    const { turnId, messageId } = await api.asks("A");
    await api.ended(turnId);
    await api.call("B", "POST", `/v1/assistant/turns/${turnId}/wrong`, {});
    const shown = await api.call("A", "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`);
    expect(shown.body.turns[0].wrong.by).toBe(world.id.B);
  });
});

describe("afterwards", () => {
  const until = async (look: () => Promise<boolean>) => {
    for (let i = 0; i < 80 && !await look(); i++) await pause(25);
    expect(await look()).toBe(true);
  };

  it("leaving removes what was kept for the one who left, and erasing a message removes the answers made from it", async () => {
    api = await startApi(world);
    const said = await api.say("A", "Something that will be erased");
    const { turnId } = await api.asks("A");
    await api.ended(turnId);
    expect((await api.call("A", "DELETE", `/v1/groups/${world.group}/messages/${said.body.id}`)).status).toBe(200);
    await until(async () => (await state(turnId)).answer === null);

    // Asked after the erasing, so that only the leaving can remove it.
    const own = await api.call("B", "POST", "/v1/assistant/turns", { groupId: world.group, question: "mine alone" });
    await api.ended(own.body.turn.id);
    expect((await state(own.body.turn.id)).question).not.toBeNull();
    expect((await api.call("B", "POST", `/v1/groups/${world.group}/leave`, {})).status).toBe(200);
    await until(async () => (await state(own.body.turn.id)).question === null);
    await restore();
  });
});

describe("a blocked message", () => {
  it("takes the answers that read it away from everyone", async () => {
    api = await startApi(world);
    const said = await api.say("B", "Something that will be blocked");
    const { turnId, messageId } = await api.asks("A");
    await api.ended(turnId);
    expect((await state(turnId)).answer).not.toBeNull();
    await operate({ pool: world.db.pool }, ["block", said.body.id]);
    expect((await state(turnId)).answer).toBeNull();
    for (const who of ["A", "B"] as const) {
      const shown = await api.call(who, "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`);
      expect(shown.text).not.toContain("Something that will be blocked");
    }
  });
});

describe("two members who look alike", () => {
  it.each(["Person A", "person a", "  Person   A ", "\uff30erson A"])("are told apart by username when one calls themselves %j", async (copy) => {
    await world.db.pool.query("UPDATE users SET display_name = $2 WHERE id = $1", [world.id.B, copy]);
    try {
      api = await startApi(world);
      await api.say("B", "I will pay it all");
      const { turnId, messageId } = await api.asks("A");
      await api.ended(turnId);
      const shown = await api.call("A", "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`);
      expect(shown.body.turns[0].answer.blocks[0].name).toMatch(/\(@user_b_[0-9a-f]+\)$/);
    } finally {
      await world.db.pool.query("UPDATE users SET display_name = 'Person B' WHERE id = $1", [world.id.B]);
    }
  });
});

describe("a private question", () => {
  it("changes nothing another member sees", async () => {
    api = await startApi(world);
    await api.say("B", "Something to quote");
    const look = async () => {
      const { turnId, messageId } = await api!.asks("B");
      await api!.ended(turnId);
      const replies = [
        await api!.call("B", "GET", "/v1/assistant"),
        await api!.call("B", "GET", `/v1/groups/${world.group}/assistant`),
        await api!.call("B", "GET", `/v1/assistant/turns?groupId=${world.group}`),
      ];
      const shown = await api!.call("B", "GET", `/v1/groups/${world.group}/assistant/turns?messages=${messageId}`);
      const health = await api!.call(null, "GET", "/v1/assistant/health");
      return [...replies.map((r) => r.body), shown.body.turns.map((t: { state: string; reason: string | null }) => [t.state, t.reason]), { ...health.body, oldestSeconds: 0 }];
    };
    const before = await look();
    // A private question that never gets an answer holds its own place and nobody else's.
    const held = world.claude.held(good);
    world.claude.script([held.behaviour]);
    const own = await api.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question: "only for me?" });
    const second = await api.call("B", "POST", "/v1/assistant/turns", { groupId: null, question: "waits behind the other private one" });
    await held.arrived;
    const during = await look();
    // Everything but B's own list of private turns, which now holds the one B just asked.
    expect([during[0], during[1], during[3], during[4]]).toEqual([before[0], before[1], before[3], before[4]]);
    expect(await operate({ pool: world.db.pool }, ["status"])).toContain("waiting 1,");
    expect((await state(own.body.turn.id)).state).toBe("RUNNING");
    expect((await state(second.body.turn.id)).state).toBe("QUEUED");
    held.release();
    await api.ended(own.body.turn.id);
  });
});

/** Reads the live stream until the function returned is called, which gives all that came. */
async function listen(base: string, who: string, path: string) {
  const abort = new AbortController();
  const response = await fetch(`${base}${path}`, { headers: { accept: "text/event-stream", cookie: `sync_session=token-of-person-${who}-0123456789` }, signal: abort.signal });
  let seen = "";
  const reader = response.body!.getReader();
  const reading = (async () => {
    for (let part = await reader.read(); !part.done; part = await reader.read()) seen += Buffer.from(part.value).toString("utf8");
  })().catch(() => {});
  return async () => { abort.abort(); await reading; return seen; };
}
const news = (stream: string) => stream.split("\n\n").filter((e) => e.startsWith("event: assistant")).map((e) => JSON.parse(e.split("data: ")[1]!) as { turnId: string; state: string });

describe("the live stream and the logs", () => {
  it("tell a group question to the members and a private one to its asker alone, without a word of either", async () => {
    api = await startApi(world);
    const planted = "PLANTED-direct-message-about-my-debt";
    const chat = randomUUID();
    const [low, high] = [world.id.A, world.id.B].sort() as [string, string];
    await world.db.pool.query("INSERT INTO direct_chats (id, a, b) VALUES ($1, $2, $3)", [chat, low, high]);
    await world.db.pool.query("INSERT INTO direct_messages (chat_id, seq, id, sender, body, client_key) VALUES ($1, 1, $2, $3, $4, 'd1')", [chat, randomUUID(), world.id.B, planted]);
    const a = await listen(api.base, "A", `/v1/groups/${world.group}/events`);
    const b = await listen(api.base, "B", `/v1/groups/${world.group}/events`);
    await api.say("B", "Something to quote");
    const group = await api.asks("A", "@sync PLANTED-group-question");
    await api.ended(group.turnId);
    const own = await api.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question: "PLANTED-private-question" });
    await api.ended(own.body.turn.id);
    await pause(300);
    const [seenA, seenB] = [await a(), await b()];
    expect(news(seenB).at(-1)).toEqual({ turnId: group.turnId, groupId: world.group, state: "DONE" });
    expect(news(seenB).every((n) => n.turnId === group.turnId)).toBe(true);
    expect(news(seenA).filter((n) => n.turnId === own.body.turn.id).at(-1)!.state).toBe("DONE");

    const health = await api.call(null, "GET", "/v1/assistant/health");
    expect(health.body).toEqual({ on: true, reason: null, waiting: 0, oldestSeconds: 0 });
    const news_ = [seenA, seenB].join().split("\n\n").filter((e) => e.startsWith("event: assistant")).join();
    const columns = await rows<{ row: string }>(
      "SELECT row_to_json(t)::text AS row FROM ai_turns t UNION ALL SELECT row_to_json(c)::text FROM ai_calls c UNION ALL SELECT row_to_json(e)::text FROM ai_erasures e");
    const places = {
      logs: world.capture.logs.join(), reports: world.capture.reports.join(), health: health.text, news: news_,
      columns: columns.map((c) => c.row).join(), cage: world.capture.frames.join(), sent: world.claude.asked.map((q) => q.text).join(),
    };
    expect(places.cage.length).toBeGreaterThan(0);
    expect(places.logs.length).toBeGreaterThan(0);
    for (const [place, held] of Object.entries(places)) {
      for (const secret of [KEY, TEXT_KEYS.split(":")[1]!, planted]) expect({ place, holds: held.includes(secret) }).toEqual({ place, holds: false });
    }
    for (const place of ["logs", "reports", "health", "news", "columns"] as const) {
      expect({ place, holds: places[place].includes("PLANTED-private-question") }).toEqual({ place, holds: false });
    }
    expect(news_).not.toContain("PLANTED");
  });
});
