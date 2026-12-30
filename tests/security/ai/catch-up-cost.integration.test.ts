/**
 * The worst case is held before a request is sent, so that no limit can be passed. A request whose reply is lost is
 * booked from its size: that booking must never be more than what was held for it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, startApi, type Api, type World } from "../../integration/ai-turns/support.ts";

let world: World;
let api: Api;
beforeAll(async () => {
  world = await createWorld();
  api = await startApi(world);
  // As long as a catch-up reads them, from two people, enough to fill it. In Hindi a letter is three bytes, not one.
  const long = "बॉयलर और किराया और यात्रा फिर से ".repeat(20).slice(0, 400);
  for (let i = 0; i < 200; i++) expect((await api.say(i % 2 ? "A" : "B", long)).status).toBe(200);
}, 120_000);
afterAll(async () => { await api?.close(); await world?.close(); });

describe("a catch-up whose reply is lost", () => {
  it("is not booked above what was held for it", async () => {
    world.claude.script([], (response) => void response.destroy());
    const made = await api.call("A", "POST", `/v1/groups/${world.group}/assistant/catch-up`, { window: "LAST_200" });
    expect(made.body.turn, made.text).not.toBeNull();
    await api.ended(made.body.turn.id);
    const { rows } = await world.db.pool.query<{ state: string; reserved: string; spent: string; sent_bytes: number }>(
      "SELECT state, reserved, spent, sent_bytes FROM ai_calls WHERE turn_id = $1", [made.body.turn.id]);
    expect(rows.length).toBeGreaterThan(0);
    for (const call of rows) expect(Number(call.spent)).toBeLessThanOrEqual(Number(call.reserved));
  }, 30_000);
});
