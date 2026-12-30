/** What does not fit what one question may cost is left out before anything is held, whole messages at a time. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MONEY_LIMITS } from "../../../packages/assistant/src/shapes/index.ts";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import { good, json, packed, type Behaviour } from "./claude.ts";
import { createWorld, startApi, type Api, type World } from "./support.ts";

let world: World;
let api: Api;
beforeAll(async () => {
  world = await createWorld();
  api = await startApi(world);
  // In Hindi a letter is three bytes.
  const long = "बॉयलर और किराया और यात्रा फिर से ".repeat(20).slice(0, 390);
  for (let i = 0; i < 120; i++) await api.say(i % 2 ? "A" : "B", `${long} ${"क".repeat(i % 7)}`);
}, 120_000);
afterAll(async () => { await api?.close(); await world?.close(); });

describe("a catch-up too long to pay for", () => {
  it("sends the newest messages whole, holds their worst case, and says how far back it goes", async () => {
    const made = await api.call("A", "POST", `/v1/groups/${world.group}/assistant/catch-up`, { window: "LAST_200" });
    await api.ended(made.body.turn.id);
    const [asked] = world.claude.asked;
    const sent = packed(asked!).messages as unknown as { at: string; untrustedText: string }[];
    expect(sent.length).toBeGreaterThan(0);
    // On Haiku the catch-up byte limit (80 KB) stops it at 60 Hindi messages before money runs out.
    expect(sent.length).toBeLessThan(120);
    for (const message of sent) expect(message.untrustedText.length).toBeGreaterThanOrEqual(390);
    const { rows } = await world.db.pool.query<{ answer: string }>("SELECT reserved::text AS answer FROM ai_calls WHERE turn_id = $1", [made.body.turn.id]);
    expect(BigInt(rows[0]!.answer) <= MONEY_LIMITS.QUESTION).toBe(true);
    const mine = await api.call("A", "GET", `/v1/assistant/turns?groupId=${world.group}`);
    expect(mine.body.turns[0].answer.catchUp).toMatchObject({ read: sent.length, from: sent[0]!.at });
  }, 30_000);
});

describe("a look-up that brings back more than one question can pay for", () => {
  it("is cut to whole messages that fit, says there is more, and never holds above the limit", async () => {
    await api.close();
    api = await startApi(world, { tools: composeTools(world.db.pool, { ports: {} }) });
    // A first request booked at ~$0.192 (Haiku long tier) leaves less room than 30 long Hindi messages take.
    const costlySearch: Behaviour = (response) => json(response, 200, {
      id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "tool_use", stop_sequence: null,
      content: [{ type: "tool_use", id: "toolu_search", name: "group_chat", input: { search: "बॉयलर", before: "", limit: 30 }, caller: { type: "direct" } }],
      usage: { input_tokens: 384_000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    });
    world.claude.script([costlySearch], good);
    const before = world.claude.asked.length;
    const turn = await api.asks("A", "@sync what was said about the बॉयलर?");
    expect((await api.ended(turn.turnId)).state).toBe("DONE");
    const [, again] = world.claude.asked.slice(before);
    const result = JSON.parse(again!.body.messages.at(-1)!.content[0]!.content!) as { messages: { untrustedText: string }[]; more: boolean };
    expect(result.messages.length).toBeLessThan(30);
    expect(result.more).toBe(true);
    for (const message of result.messages) expect(message.untrustedText.length).toBeGreaterThanOrEqual(390);
    // And verify the second request's reservation stayed within the question's limit.
    const { rows } = await world.db.pool.query<{ total: string }>("SELECT sum(CASE state WHEN 'RESERVED' THEN reserved ELSE spent END)::text AS total FROM ai_calls WHERE turn_id = $1", [turn.turnId]);
    expect(BigInt(rows[0]!.total) <= MONEY_LIMITS.QUESTION).toBe(true);
  }, 60_000);
});
