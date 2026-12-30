/**
 * A chat event of a kind this code does not know, such as a newer server may write. Its words are no message: nothing
 * of it reaches Claude by the pack, the search, the history or a catch-up, and the answer still comes.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import { good, uses, type Asked, type Behaviour } from "../../integration/ai-turns/claude.ts";
import { createWorld, startApi, type Api, type World } from "../../integration/ai-turns/support.ts";

let world: World;
let api: Api;

const plant = async (kind: string, actor: string, payload: object) => {
  await world.db.pool.query(
    `INSERT INTO chat_events (id, group_id, seq, kind, actor, payload)
     SELECT $1, $2, coalesce(max(seq), 0) + 1, $3, $4, $5::jsonb FROM chat_events WHERE group_id = $2`,
    [randomUUID(), world.group, kind, actor, JSON.stringify(payload)]);
  await world.db.pool.query("UPDATE groups SET next_seq = (SELECT max(seq) + 1 FROM chat_events WHERE group_id = $1) WHERE id = $1", [world.group]);
};

beforeAll(async () => {
  world = await createWorld();
  api = await startApi(world, { tools: composeTools(world.db.pool, { ports: {} }) });
  await api.say("B", "the boiler note qzmessage");
  await plant("AGENT_REVOKED", "system", {});
  await plant("SOMETHING_NEW", world.id.B, { text: "the boiler qzlater" });
  await plant("SOMETHING_NEW", "system", { text: "the boiler qzsystem", notice: "A_LATER_NOTICE" });
}, 90_000);
afterAll(async () => { await api?.close(); await world?.close(); });

const results = (asked: Asked) => asked.body.messages.at(-1)!.content.map((block) => block.content ?? "").join("");
const unseen = (asked: readonly Asked[]) => {
  for (const one of asked) for (const word of ["qzlater", "qzsystem", "SOMETHING_NEW"]) expect(one.text).not.toContain(word);
};
const looksUp: Behaviour = (response, asked) => (asked.body.messages.length > 3 ? good
  : uses(["group_chat", { search: "boiler", before: "", limit: 30 }], ["group_history", { about: "ANY", limit: 20 }]))(response, asked);

describe("a chat event of a later kind", () => {
  it("is not in a group question, its chat search or the group's history", async () => {
    world.claude.script([], looksUp);
    const { turnId } = await api.asks("A", "@sync what was said about the boiler?");
    expect(await api.ended(turnId)).toMatchObject({ state: "DONE" });
    expect(world.claude.asked).toHaveLength(2);
    unseen(world.claude.asked);
    const found = results(world.claude.asked[1]!);
    // Both look-ups ran: the message beside it was found, and the one card this code knows.
    expect(found).toContain("qzmessage");
    expect(found).toContain("The lending agent was stopped.");
    expect(found.match(/"printed"/g)).toHaveLength(1);
  });

  it("is not in a catch-up, which says it read the one message", async () => {
    world.claude.script([]);
    const made = await api.call("A", "POST", `/v1/groups/${world.group}/assistant/catch-up`, { window: "LAST_200" });
    expect(await api.ended(made.body.turn.id)).toMatchObject({ state: "DONE" });
    expect(world.claude.asked[0]!.text).toContain("qzmessage");
    unseen(world.claude.asked);
  });
});
