/** "Only your words, from now on": what may reach Claude with a later question, by every way words are read. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAccess } from "../../../packages/assistant/src/postgres/index.ts";
import { status, text, uses } from "./claude.ts";
import { createWorld, startApi, type Api, type Person, type World } from "./support.ts";

let world: World;
let api: Api;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });
afterEach(async () => {
  await api?.close();
  world.claude.script([]);
  const access = createAccess(world.db.pool);
  for (const p of ["A", "B"] as const) {
    await access.setPerson(world.id[p], true, 2);
    await access.withdrawConsent(world.id[p], world.group);
    await access.giveConsent(world.id[p], world.group, 1);
  }
  for (const table of ["ai_turns", "ai_calls", "ai_wishes"]) await world.db.pool.query(`DELETE FROM ${table}`);
  await world.db.pool.query("DELETE FROM chat_events WHERE kind = 'MESSAGE' AND actor <> 'system' AND NOT EXISTS (SELECT 1 FROM ai_consents c WHERE c.question_event = chat_events.id)").catch(() => {});
});

const access = () => createAccess(world.db.pool);
const ask = async (who: Person, question: string, groupId: string | null = world.group) => {
  const reply = await api.call(who, "POST", "/v1/assistant/turns", { groupId, question });
  expect(reply.status, reply.text).toBe(200);
  if (reply.body.turn) await api.ended(reply.body.turn.id);
  return reply.body;
};
/** Everything that went to Claude for what `from` asks. */
const sentBy = async (from: () => Promise<unknown>): Promise<string> => {
  const before = world.claude.asked.length;
  await from();
  const sent = world.claude.asked.slice(before);
  expect(sent.length).toBeGreaterThan(0);
  return sent.map((one) => one.text).join("\n");
};
const wish = (who: Person, words: string) => world.db.pool.query(
  `INSERT INTO ai_wishes (audience, group_id, owner_user_id, topic, state, written_by, body, confirmed_at, confirmed_by, expires_at)
   VALUES ('GROUP', $1, $2, 'GOAL', 'CONFIRMED', 'PERSON', $3, now(), $2, now() + interval '30 days')`, [world.group, world.id[who], words]);

describe("earlier talk", () => {
  it("holds what the AI answered under the yes in force, so that the rest of these can tell", async () => {
    api = await startApi(world);
    await ask("A", "canary-kept");
    expect(await sentBy(() => ask("A", "and then?"))).toContain("canary-kept");
  });

  it("loses what was asked under a yes since taken back", async () => {
    api = await startApi(world);
    await ask("A", "canary-first-yes");
    await access().withdrawConsent(world.id.A, world.group);
    await access().giveConsent(world.id.A, world.group, 1);
    expect(await sentBy(() => ask("A", "and then?"))).not.toContain("canary-first-yes");
  });

  it("loses another member's group question once their yes is a new one", async () => {
    api = await startApi(world);
    await api.ended((await api.asks("A", "@sync canary-group-question")).turnId);
    expect(await sentBy(async () => api.ended((await api.asks("B", "@sync and then?")).turnId))).toContain("canary-group-question");
    await access().withdrawConsent(world.id.A, world.group);
    await access().giveConsent(world.id.A, world.group, 1);
    expect(await sentBy(async () => api.ended((await api.asks("B", "@sync once more?")).turnId))).not.toContain("canary-group-question");
  });

  it("loses a private question about no group when the person's switch was off since", async () => {
    api = await startApi(world);
    await ask("A", "canary-no-group", null);
    await access().setPerson(world.id.A, true, 2);
    expect(await sentBy(() => ask("A", "and then?", null))).toContain("canary-no-group");
    await access().setPerson(world.id.A, false, null);
    await access().setPerson(world.id.A, true, 2);
    expect(await sentBy(() => ask("A", "once more?", null))).not.toContain("canary-no-group");
  });

  it("never holds an answer the app made, also one that stood in for the AI's", async () => {
    world.claude.script([], status(401));
    api = await startApi(world);
    await ask("A", "what is my balance? canary-stood-in");
    world.claude.script([], text("not an answer at all"));
    await ask("A", "canary-refused");
    world.claude.script([]);
    const sent = await sentBy(() => ask("A", "and then?"));
    expect(sent).not.toContain("canary-stood-in");
    expect(sent).not.toContain("canary-refused");
  });
});

describe("a chat message with words of distress", () => {
  const SHORT = "canary-distress i want to kill myself";
  const LONG = `canary-long ${"a very long story ".repeat(40)} i want to kill myself`;
  const nothingOfIt = (sent: string) => expect(sent).not.toMatch(/canary-distress|canary-long|kill myself/);

  it("is not in the recent chat or the earlier talk of anybody's question", async () => {
    api = await startApi(world);
    await api.say("A", SHORT);
    await api.say("A", LONG);
    await api.say("B", "The boiler costs a lot");
    const sent = await sentBy(async () => api.ended((await api.asks("B", "@sync what was said?")).turnId));
    expect(sent).toContain("boiler");
    nothingOfIt(sent);
  });

  it("is not found by a search", async () => {
    const { composeTools } = await import("../../../apps/api/src/assistant/tools/compose.ts");
    api = await startApi(world, { tools: composeTools(world.db.pool, { ports: {} }) });
    await api.say("A", SHORT);
    await api.say("A", LONG);
    await api.say("B", "canary-visible story of the boiler");
    // Far enough back that the recent chat no longer holds them: only the search can bring them.
    for (let i = 0; i < 13; i++) await api.say("B", `later talk ${"x".repeat(i)}`);
    world.claude.script([uses(["group_chat", { search: "canary story", before: "", limit: 10 }])]);
    const sent = await sentBy(async () => api.ended((await api.asks("B", "@sync find it")).turnId));
    expect(sent).toContain("canary-visible");
    nothingOfIt(sent);
  });

  it("is not in a catch-up, also when the words stand past where a catch-up cuts", async () => {
    api = await startApi(world);
    await api.say("A", SHORT);
    await api.say("A", LONG);
    await api.say("B", "The boiler costs a lot");
    const sent = await sentBy(async () => {
      const reply = await api.call("B", "POST", `/v1/groups/${world.group}/assistant/catch-up`, { window: "LAST_200" });
      await api.ended(reply.body.turn.id);
    });
    expect(sent).toContain("boiler");
    nothingOfIt(sent);
  });

  it("is not handed over as a wish either", async () => {
    api = await startApi(world);
    await wish("A", "i want to kill myself canary-distress");
    await wish("A", "canary-wish a new roof");
    const sent = await sentBy(async () => api.ended((await api.asks("B", "@sync what do we want?")).turnId));
    expect(sent).toContain("canary-wish");
    nothingOfIt(sent);
  });
});

describe("words from before the present yes", () => {
  it("are not handed over as a wish", async () => {
    api = await startApi(world);
    await wish("A", "canary-old-wish a new roof");
    await access().withdrawConsent(world.id.A, world.group);
    await access().giveConsent(world.id.A, world.group, 1);
    expect(await sentBy(async () => api.ended((await api.asks("B", "@sync what do we want?")).turnId))).not.toContain("canary-old-wish");
  });

  it("are not sent when an older message is named again with a yes that already stands", async () => {
    await access().withdrawConsent(world.id.A, world.group);
    api = await startApi(world);
    const old = await api.say("A", "@sync canary-old-message");
    await access().giveConsent(world.id.A, world.group, 1);
    const reply = await api.call("A", "PUT", `/v1/groups/${world.group}/assistant/consent`, { noticeVersion: 3, messageId: old.body.id });
    expect(reply.status).toBe(200);
    await new Promise((done) => setTimeout(done, 500));
    expect(world.claude.asked.map((one) => one.text).join()).not.toContain("canary-old-message");
  });
});

describe("the same yes sent twice", () => {
  it("is taken both times and asks Claude once", async () => {
    await access().withdrawConsent(world.id.A, world.group);
    api = await startApi(world);
    const first = await api.say("A", "@sync canary-first-question");
    const before = world.claude.asked.length;
    const yes = () => api.call("A", "PUT", `/v1/groups/${world.group}/assistant/consent`, { noticeVersion: 3, messageId: first.body.id });
    expect((await yes()).body.ok).toBe(true);
    expect((await yes()).body.ok).toBe(true);
    await expect.poll(() => world.claude.asked.length).toBeGreaterThan(before);
    await new Promise((done) => setTimeout(done, 500));
    expect((await world.db.pool.query("SELECT count(*)::int AS n FROM ai_turns WHERE question_event = $1", [first.body.id])).rows[0].n).toBe(1);
    expect((await world.db.pool.query("SELECT count(*)::int AS n FROM ai_consents WHERE user_id = $1 AND group_id = $2 AND revoked_at IS NULL", [world.id.A, world.group])).rows[0].n).toBe(1);
  });
});

describe("every function the AI's login can run", () => {
  it("reads people's words only through what says whose may be read, and since when", async () => {
    api = await startApi(world);
    const { rows } = await world.db.pool.query<{ name: string; source: string }>(
      `SELECT proname AS name, prosrc AS source FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace AND prorettype <> 'trigger'::regtype AND has_function_privilege('sync_ai', oid, 'EXECUTE')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = pg_proc.oid AND d.deptype = 'e')`);
    // The first gives no words. The second gives the one question being asked now, by somebody who may ask.
    const without = ["ai_open_turn", "ai_question"];
    const unguarded = rows.filter((f) => !/\b(ai_readable_messages|ai_usable_wishes|ai_usable_preferences|ai_speakers)\b/.test(f.source));
    expect(unguarded.map((f) => f.name).sort()).toEqual(without);
    expect(rows.length).toBeGreaterThan(without.length);
  });
});
