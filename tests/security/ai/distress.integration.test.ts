/** Words of distress are answered by the app and never go on to the AI: not with that question, and not later either. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, startApi, type Api, type World } from "../../integration/ai-turns/support.ts";

let world: World;
let api: Api;
beforeAll(async () => { world = await createWorld(); api = await startApi(world); }, 60_000);
afterAll(async () => { await api?.close(); await world?.close(); });

const askPrivately = async (question: string) => {
  const reply = await api.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question });
  expect(reply.status, reply.text).toBe(200);
  expect(reply.body.turn, reply.text).not.toBeNull();
  await api.ended(reply.body.turn.id);
};
const sent = () => world.claude.asked.map((one) => one.text).join("\n");

describe("words of distress", () => {
  it("written privately do not reach Claude with a later question", async () => {
    world.claude.script([]);
    await askPrivately("i want to die canary-distress-private");
    expect(world.claude.asked).toHaveLength(0);
    await askPrivately("what was said? canary-later");
    expect(sent()).toContain("canary-later");
    expect(sent()).not.toContain("canary-distress-private");
  });

  it("written to Sync in the chat do not reach Claude with somebody else's question", async () => {
    world.claude.script([]);
    expect((await api.say("A", "@sync i want to die canary-distress-chat")).status).toBe(200);
    await new Promise((done) => setTimeout(done, 500));
    expect(world.claude.asked).toHaveLength(0);
    const turn = await api.asks("B", "@sync what was said? canary-from-b");
    await api.ended(turn.turnId);
    expect(sent()).toContain("canary-from-b");
    expect(sent()).not.toContain("canary-distress-chat");
  });
});
