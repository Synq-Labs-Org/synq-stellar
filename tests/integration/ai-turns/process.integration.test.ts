/** Off, stuck, stopped, killed and doubled: chat goes on, no turn hangs, nothing is sent twice and no money is lost. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { operate } from "../../../apps/api/src/assistant/operator.ts";
import { CageUnavailable } from "../../../packages/cage/src/index.ts";
import { createTurns } from "../../../packages/assistant/src/postgres/index.ts";
import { signedBytesCipher } from "../../../packages/ledger/src/index.ts";
import { available, good, never, uses } from "./claude.ts";
import { assistantSettings, createWorld, KEY, startApi, TEXT_KEYS, type Api, type World } from "./support.ts";

let world: World;
let api: Api | undefined;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });
afterEach(async () => { await api?.close(); api = undefined; world.claude.script([]); await world.db.pool.query("DELETE FROM ai_calls"); });

const rows = async <T extends object>(sql: string, values: unknown[] = []) => (await world.db.pool.query<T>(sql, values)).rows;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const timed = async <T>(work: () => Promise<T>): Promise<[T, number]> => {
  const at = performance.now();
  return [await work(), performance.now() - at];
};

describe("off", () => {
  it("is the default, and takes the secrets out of the environment either way", () => {
    const env = { ANTHROPIC_API_KEY: KEY, AI_TEXT_KEYS: TEXT_KEYS, AI_DATABASE_PASSWORD: "p" };
    expect(assistantSettings(env, "postgres://u:p@127.0.0.1/db")).toBeNull();
    expect(env).toEqual({});
    expect(assistantSettings({ AI_ENABLED: "true" }, "postgres://u:p@127.0.0.1/db")).toBeNull();
  });

  it("needs a key, a password for the reads and keys of its own, and never borrows the signing keys", () => {
    process.env.SIGNED_BYTES_KEYS ??= TEXT_KEYS;
    const settings = assistantSettings({ AI_ENABLED: "1" }, "postgres://u:p@127.0.0.1/db")!;
    expect(settings).toMatchObject({ claude: null, cipher: null, readDatabaseUrl: null, cages: 2 });
    const full = assistantSettings({ AI_ENABLED: "1", ANTHROPIC_API_KEY: KEY, AI_TEXT_KEYS: TEXT_KEYS, AI_DATABASE_PASSWORD: "a b/c" }, "postgres://u:p@127.0.0.1/db")!;
    expect(full.readDatabaseUrl).toContain("sync_ai:");
    expect(JSON.stringify(full)).not.toContain(KEY);
    expect(() => assistantSettings({ AI_ENABLED: "1", AI_CAGES: "1" }, "postgres://u:p@127.0.0.1/db")).toThrow("AI_CAGES");
  });

  it("has no route, asks nothing and leaves every reply as it was", async () => {
    api = await startApi(world, { off: true });
    for (const [method, path] of [["GET", "/v1/assistant"], ["GET", "/v1/assistant/health"], ["GET", `/v1/groups/${world.group}/assistant`], ["POST", "/v1/assistant/turns"]] as const) {
      const reply = await api.call("A", method, path, method === "POST" ? {} : undefined);
      expect([reply.status, reply.body.error.code]).toEqual([404, "ROUTE_NOT_FOUND"]);
    }
    const posted = await api.say("A", "@sync are you there?");
    expect((await api.call("A", "GET", `/v1/groups/${world.group}/messages`)).body.events.at(-1)).toEqual(posted.body);
    await pause(100);
    expect(await api.turnFor(posted.body.id)).toBeUndefined();
    const description = await api.call("A", "GET", "/v1/openapi.json");
    expect(description.text).not.toContain("assistant");
  });

  it("says so and asks nothing when it is not set up", async () => {
    api = await startApi(world, { settings: world.settings({ claude: null }) });
    const posted = await api.say("A", "@sync hello");
    await pause(100);
    expect(await api.turnFor(posted.body.id)).toBeUndefined();
    const asked = await api.call("A", "POST", "/v1/assistant/turns", { groupId: null, question: "hello" });
    expect(asked.body).toEqual({ turn: null, reason: "NOT_SET_UP", sentence: "This is not set up yet." });
    expect((await api.call(null, "GET", "/v1/assistant/health")).body).toMatchObject({ on: false, reason: "NOT_SET_UP" });
  });

  it("stays off without a cage, never runs without one and tries again later", async () => {
    let tries = 0;
    let works = false;
    api = await startApi(world, { openCage: async () => { tries++; if (!works) throw new CageUnavailable(["test"]); return world.cage(); }, timing: { cageRetryMs: 100 } });
    await pause(400);
    expect(tries).toBeGreaterThanOrEqual(2);
    expect(tries).toBeLessThanOrEqual(3);
    expect((await api.call("A", "GET", "/v1/assistant")).body).toMatchObject({ available: false, reason: "CAGE_UNAVAILABLE" });
    const posted = await api.say("A", "@sync hello");
    await pause(100);
    expect(await api.turnFor(posted.body.id)).toBeUndefined();
    expect(world.claude.asked).toHaveLength(0);
    works = true;
    await pause(900);
    expect((await api.call("A", "GET", "/v1/assistant")).body.available).toBe(true);
    await api.ended((await api.asks("A")).turnId);
  });

  it("is the operator's to switch, and to let a group in", async () => {
    api = await startApi(world);
    await operate({ pool: world.db.pool }, ["off"]);
    expect((await api.call("A", "GET", "/v1/assistant")).body).toMatchObject({ available: false, reason: "AI_OFF" });
    await operate({ pool: world.db.pool }, ["on"]);
    await operate({ pool: world.db.pool }, ["disallow", world.group]);
    expect((await api.call("A", "GET", `/v1/groups/${world.group}/assistant`)).body.group.allowed).toBe(false);
    await operate({ pool: world.db.pool }, ["allow", world.group]);
    const posted = await api.say("A", "a message to block");
    await operate({ pool: world.db.pool }, ["block", posted.body.id]);
    expect(await rows("SELECT 1 FROM ai_blocked_sources WHERE event_id = $1", [posted.body.id])).toHaveLength(1);
    await expect(operate({ pool: world.db.pool }, ["off", "now"])).rejects.toMatchObject({ code: "REQUEST_INVALID" });
  });
});

describe("chat does not wait for Sync", () => {
  /** Sends a message that calls Sync and then leaves the group, both timed. */
  const chatAndLeave = async (server: Api) => {
    const [posted, sending] = await timed(() => server.say("A", "@sync are you there?"));
    expect(posted.status).toBe(200);
    expect(sending).toBeLessThan(500);
    const [left, leaving] = await timed(() => server.call("B", "POST", `/v1/groups/${world.group}/leave`, {}));
    expect(left.status).toBe(200);
    expect(leaving).toBeLessThan(2_000);
    await world.db.pool.query("UPDATE memberships SET status = 'ACTIVE' WHERE group_id = $1 AND user_id = $2", [world.group, world.id.B]);
  };

  it("with every AI table locked", async () => {
    api = await startApi(world);
    const holder = await world.db.pool.connect();
    try {
      await holder.query("BEGIN");
      const tables = (await holder.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE tablename LIKE 'ai\\_%'")).rows.map((r) => r.tablename);
      expect(tables.length).toBeGreaterThan(5);
      await holder.query(`LOCK TABLE ${tables.join(", ")} IN ACCESS EXCLUSIVE MODE`);
      await chatAndLeave(api);
      await pause(1_500);
      await chatAndLeave(api);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  }, 30_000);

  it("with the cage broken", async () => {
    api = await startApi(world, { openCage: async () => { throw new CageUnavailable(["test"]); } });
    await chatAndLeave(api);
  });

  it("with Claude silent", async () => {
    world.claude.script([], never);
    api = await startApi(world);
    await api.asks("A");
    await chatAndLeave(api);
  });
});

describe("a database that was busy when the question came", () => {
  it("still answers it, once", async () => {
    api = await startApi(world);
    const holder = await world.db.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('ai-open', 0))");
      const posted = await api.say("A", "@sync are you there?");
      // Longer than one try waits.
      await pause(1_000);
      expect(await api.turnFor(posted.body.id)).toBeUndefined();
      await holder.query("COMMIT");
      const turn = await expect.poll(() => api!.turnFor(posted.body.id), { timeout: 4_000 }).toBeDefined().then(() => api!.turnFor(posted.body.id));
      expect(await api.ended(turn!.id)).toMatchObject({ state: "DONE" });
      expect(await rows("SELECT id FROM ai_turns WHERE question_event = $1", [posted.body.id])).toHaveLength(1);
    } finally {
      holder.release();
    }
  });
});

describe("two processes", () => {
  it("run each turn once", async () => {
    api = await startApi(world);
    const second = await startApi(world, { settings: world.settings({ owner: "api-other" }) });
    try {
      const asked = await Promise.all(["A", "B"].flatMap((who) => [0, 1].map(() => api!.asks(who as "A" | "B"))));
      for (const turn of asked) await api.ended(turn.turnId, 15_000);
      expect(await rows("SELECT state, count(*)::int AS n FROM ai_turns WHERE id = ANY($1::uuid[]) GROUP BY state", [asked.map((t) => t.turnId)])).toEqual([{ state: "DONE", n: 4 }]);
      expect(world.claude.asked).toHaveLength(4);
      expect(await rows("SELECT turn_id FROM ai_calls GROUP BY turn_id HAVING count(*) > 1")).toEqual([]);
    } finally {
      await second.close();
    }
  }, 30_000);
});

describe("the API killed in the middle of a turn", () => {
  const child = fileURLToPath(new URL("child.ts", import.meta.url));

  it.each([
    ["CLAIMED", 0, []], ["PACKED", 0, []], ["RESERVED", 0, ["UNCERTAIN"]], ["SENT", 1, ["UNCERTAIN"]],
    ["SETTLED", 1, ["SETTLED"]], ["TOOL_RUN", 1, ["SETTLED"]], ["ANSWERED", 2, ["SETTLED", "SETTLED"]],
  ] as const)("at %s leaves no turn hanging, sends nothing again and loses no money", async (point, sent, booked) => {
    world.claude.script([uses(available)], good);
    const settings = world.settings();
    const groupId = world.group;
    const said = (await rows<{ id: string }>(
      `INSERT INTO chat_events (id, group_id, seq, kind, actor, payload, occurred_at) SELECT $1, $2, coalesce(max(seq), 0) + 1, 'MESSAGE', $3, '{"text":"@sync hello"}', now()
         FROM chat_events WHERE group_id = $2 RETURNING id`, [randomUUID(), groupId, world.id.A]))[0]!;
    await world.db.pool.query("UPDATE groups SET next_seq = (SELECT max(seq) + 1 FROM chat_events WHERE group_id = $1) WHERE id = $1", [groupId]);
    const made = await createTurns(world.db.pool, signedBytesCipher(TEXT_KEYS)!).forMessage({ userId: world.id.A, groupId, messageId: said.id });

    const process_ = spawn(process.execPath, [child], {
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        DATABASE: settings.databaseUrl, READS: settings.readDatabaseUrl!, BUNDLE: world.bundle("honest"), PORT_OF_CLAUDE: String(world.claude.port),
        TEXT_KEYS, KILL_AT: point,
      },
    });
    let errors = "";
    process_.stderr.on("data", (chunk) => { errors += String(chunk); });
    const signal = await new Promise((resolve) => process_.on("exit", (_code, by) => resolve(by)));
    expect({ signal, errors }).toEqual({ signal: "SIGKILL", errors: expect.any(String) });
    expect(world.claude.asked).toHaveLength(sent);

    // The same process started again.
    api = await startApi(world, { settings: world.settings({ owner: "api-killed" }) });
    expect(await api.ended(made!.id)).toMatchObject({ state: "FAILED", reason: "INTERRUPTED", answer: null });
    await pause(300);
    expect(world.claude.asked).toHaveLength(sent);
    const calls = await rows<{ state: string; spent: string }>("SELECT state, spent::text FROM ai_calls ORDER BY created_at, id");
    expect(calls.map((c) => c.state)).toEqual(booked);
    expect(calls.every((c) => BigInt(c.spent) > 0n)).toBe(true);
  }, 30_000);
});

describe("places at once", () => {
  it("keeps one for the group and one for private questions", async () => {
    world.claude.script([], never);
    api = await startApi(world);
    for (const who of ["A", "B"] as const) await api.call(who, "POST", "/v1/assistant/turns", { groupId: world.group, question: "mine" });
    await pause(300);
    const running = async () => (await rows<{ kind: string }>("SELECT kind FROM ai_turns WHERE state = 'RUNNING' ORDER BY kind")).map((r) => r.kind);
    expect(await running()).toEqual(["PRIVATE"]);
    await api.asks("A");
    await api.asks("B");
    await pause(300);
    expect(await running()).toEqual(["GROUP", "PRIVATE"]);
  });
});
