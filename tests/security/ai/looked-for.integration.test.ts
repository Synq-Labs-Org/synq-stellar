/**
 * The words the model searches the chat for are shown under its answer as "Looked for", to the whole group for a group
 * question. They are the model's words, so no link and no figure of its own may reach the page that way either.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import { good, uses } from "../../integration/ai-turns/claude.ts";
import { createWorld, startApi, type Api, type World } from "../../integration/ai-turns/support.ts";

let world: World;
let api: Api;
beforeAll(async () => {
  world = await createWorld();
  api = await startApi(world, { tools: composeTools(world.db.pool, { ports: {} }) });
  await api.say("B", "the boiler is broken");
}, 60_000);
afterAll(async () => { await api?.close(); await world?.close(); });

describe("what the model looked for", () => {
  it.each([
    ["a link", "boiler evil.example/claim", "evil.example"],
    ["a web address", "boiler https://evil.example", "https"],
    ["a figure", "boiler 5000 USDC", "5000"],
    ["a figure in words", "boiler send five hundred", "hundred"],
    ["a claim", "boiler payment sent approved", "approved"],
    ["an account address", `boiler G${"A".repeat(39)}`, "AAAAAAAA"],
  ])("does not show %s", async (_, search, planted) => {
    world.claude.script([uses(["group_chat", { search, before: "", limit: 5 }])], good);
    const turn = await api.asks("A", "@sync what was said about the boiler?");
    const done = await api.ended(turn.turnId);
    expect(done.state, done.reason ?? "").toBe("DONE");
    expect(world.claude.asked.length).toBeGreaterThan(1);
    const searched = (JSON.parse(done.answer!) as { searched: string[] }).searched;
    expect(searched.join(" ")).not.toContain(planted);
  });
});
