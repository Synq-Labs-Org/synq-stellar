/**
 * A repeated message makes the turn it lacks. The repeat may come late, twice at once, or after the asker's mind or the
 * message has changed: it must never send words the asker did not allow when they wrote them, or ones since erased.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAccess } from "../../../packages/assistant/src/postgres/index.ts";
import { NOTICE } from "../../../apps/api/src/assistant/notice.ts";
import { createWorld, startApi, type Api, type World } from "../../integration/ai-turns/support.ts";

let world: World;
let api: Api;
beforeAll(async () => { world = await createWorld(); api = await startApi(world); }, 60_000);
afterAll(async () => { await api?.close(); await world?.close(); });
const access = () => createAccess(world.db.pool);
beforeEach(async () => {
  await access().setPerson(world.id.A, true, 2);
  await access().giveConsent(world.id.A, world.group, NOTICE.version);
  world.claude.script([]);
});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const post = async (words: string, key: string) => {
  const reply = await api.say("A", words, key);
  expect(reply.status, reply.text).toBe(200);
  await pause(600);
  return reply.body.id as string;
};
const sent = () => world.claude.asked.map((one) => one.text).join("\n");

/** Each: what keeps the first arrival from making a turn, and what changes before the second. */
const THEN: readonly (readonly [string, () => Promise<unknown>, () => Promise<unknown>])[] = [
  ["before the yes", () => access().withdrawConsent(world.id.A, world.group), () => access().giveConsent(world.id.A, world.group, NOTICE.version)],
  ["while their own switch was off", () => access().setPerson(world.id.A, false, null), () => access().setPerson(world.id.A, true, 2)],
];

describe("a message that arrives again", () => {
  it.each(THEN)("is not sent to Claude when it was written %s", async (_name, before, after) => {
    const word = `qz${randomUUID().slice(0, 6)}`;
    const key = randomUUID();
    await before();
    const messageId = await post(`@sync the boiler ${word}`, key);
    expect(await api.turnFor(messageId)).toBeUndefined();
    await after();
    expect((await api.say("A", `@sync the boiler ${word}`, key)).body.id).toBe(messageId);
    await pause(1_500);
    expect(sent()).not.toContain(word);
  }, 30_000);

  /** Holds the turns table, so that the first arrival saves the message and no turn. */
  const lost = async (words: string, key: string) => {
    const stuck = await world.db.pool.connect();
    try {
      await stuck.query("BEGIN");
      await stuck.query("LOCK TABLE ai_turns IN EXCLUSIVE MODE");
      const reply = await api.say("A", words, key);
      expect(reply.status, reply.text).toBe(200);
      await pause(2_000);
      return reply.body.id as string;
    } finally {
      await stuck.query("ROLLBACK");
      stuck.release();
    }
  };

  it("is not sent once it was erased", async () => {
    const key = randomUUID();
    const messageId = await lost("@sync the boiler qzerasedlater", key);
    expect((await api.call("A", "DELETE", `/v1/groups/${world.group}/messages/${messageId}`)).status).toBe(200);
    await api.say("A", "@sync the boiler qzerasedlater", key);
    await pause(1_500);
    expect(sent()).not.toContain("qzerasedlater");
  }, 30_000);

  it("is not sent once the yes was taken back", async () => {
    const key = randomUUID();
    await lost("@sync the boiler qztakenback", key);
    await access().withdrawConsent(world.id.A, world.group);
    await api.say("A", "@sync the boiler qztakenback", key);
    await pause(1_500);
    expect(sent()).not.toContain("qztakenback");
  }, 30_000);

  it("makes one turn when it arrives many times at once", async () => {
    const key = randomUUID();
    const messageId = await lost("@sync the boiler qzmany", key);
    await Promise.all(Array.from({ length: 8 }, () => api.say("A", "@sync the boiler qzmany", key)));
    await pause(2_000);
    const { rows } = await world.db.pool.query("SELECT id FROM ai_turns WHERE question_event = $1", [messageId]);
    expect(rows).toHaveLength(1);
  }, 30_000);
});
