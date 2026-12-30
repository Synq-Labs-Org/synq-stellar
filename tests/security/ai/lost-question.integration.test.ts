/**
 * A message is saved before its turn is made. When the turn could not be made, the same message arriving again (the
 * same key) must make it: otherwise a question stands in the chat that nothing will ever answer.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, startApi, type Api, type World } from "../../integration/ai-turns/support.ts";

let world: World;
let api: Api;
beforeAll(async () => { world = await createWorld(); api = await startApi(world); }, 60_000);
afterAll(async () => { await api?.close(); await world?.close(); });

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("a question whose turn was not made", () => {
  it("gets its turn when the same message arrives again", async () => {
    const key = randomUUID();
    const stuck = await world.db.pool.connect();
    let messageId: string;
    try {
      // Turns can be read and not made, as when the database is stuck for a moment.
      await stuck.query("BEGIN");
      await stuck.query("LOCK TABLE ai_turns IN EXCLUSIVE MODE");
      const first = await api.say("A", "@sync what was said?", key);
      expect(first.status, first.text).toBe(200);
      messageId = first.body.id;
      await pause(2_000);
    } finally {
      await stuck.query("ROLLBACK");
      stuck.release();
    }
    expect(await api.turnFor(messageId)).toBeUndefined();

    const again = await api.say("A", "@sync what was said?", key);
    expect(again.body.id).toBe(messageId);
    await pause(2_000);
    expect(await api.turnFor(messageId)).toBeDefined();
  }, 30_000);
});
