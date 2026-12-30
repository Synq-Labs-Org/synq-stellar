/** The yes says "Only your words, from now on": nothing a person asked Sync before it may reach Anthropic later. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAccess } from "../../../packages/assistant/src/postgres/index.ts";
import { createWorld, startApi, type Api, type World } from "../../integration/ai-turns/support.ts";

let world: World;
let api: Api;
beforeAll(async () => { world = await createWorld(); api = await startApi(world); }, 60_000);
afterAll(async () => { await api?.close(); await world?.close(); });

const askPrivately = async (question: string) => {
  const reply = await api.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question });
  expect(reply.status, reply.text).toBe(200);
  if (reply.body.turn) await api.ended(reply.body.turn.id);
  return reply.body;
};

describe("words written to the app before the yes", () => {
  it("do not reach Claude with a later question", async () => {
    const access = createAccess(world.db.pool);
    await access.withdrawConsent(world.id.A, world.group);
    world.claude.script([]);
    // Answered by the app itself, "From the app, no AI", because there is no yes.
    const before = await askPrivately("how do I get my money out? canary-before-the-yes");
    expect(before.turn).not.toBeNull();
    expect(world.claude.asked).toHaveLength(0);

    expect(await access.giveConsent(world.id.A, world.group, 1)).toBe(true);
    await askPrivately("what was said? canary-after-the-yes");
    const sent = world.claude.asked.map((one) => one.text).join("\n");
    expect(sent).toContain("canary-after-the-yes");
    expect(sent).not.toContain("canary-before-the-yes");
  });
});
