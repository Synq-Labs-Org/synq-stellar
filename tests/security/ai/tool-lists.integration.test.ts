/**
 * What Claude may look up in each place, through the whole server with its real tools. The lists are written out here,
 * so that a tool added to a place is seen as well as a check taken away.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import { TOOL_NAMES, type ToolName } from "../../../packages/assistant/src/shapes/index.ts";
import { uses } from "../../integration/ai-turns/claude.ts";
import { createWorld, startApi, type Api, type World } from "../../integration/ai-turns/support.ts";

const ABOUT_A_GROUP = [
  "context", "whats_available", "explain", "group_money", "group_rules", "group_history", "group_chat", "market_facts",
  "who_is", "preview", "work_out", "open_screen",
];
const PLACES = {
  "a group question": ABOUT_A_GROUP,
  "a private question about a group": ABOUT_A_GROUP,
  "a private question": ["context", "whats_available", "explain", "market_facts", "my_money", "my_activity", "who_is", "preview", "work_out", "open_screen"],
  "a catch-up": ["context", "group_money", "group_rules", "group_history"],
} as const;
type Place = keyof typeof PLACES;

/** Inputs each tool would take, so that only the list can be what refuses it. */
const INPUTS: Record<Exclude<ToolName, "context">, object> = {
  whats_available: { about: "ANY" }, explain: { topics: ["leaving"] }, group_money: { parts: ["HOLDINGS"] }, group_rules: { part: "IN_FORCE", rule: "NONE" },
  group_history: { about: "ANY", limit: 20 }, group_chat: { search: "boiler", before: "", limit: 20 }, market_facts: { what: "PRICE", coin: "ANY" },
  my_money: { include: ["ACCOUNT"] }, my_activity: { mode: "RECENT", kind: "ANY", ref: "", limit: 20 }, who_is: { words: "boiler" },
  preview: { preview: { kind: "DEPOSIT", coin: "USDC", amount: { from: "QUESTION", words: "10", fact: "" } } },
  work_out: { sum: { do: "SPLIT", total: { from: "QUESTION", words: "60", fact: "" }, ways: { from: "QUESTION", words: "4", fact: "" } } },
  draft: { draft: { kind: "PAYMENT", coin: "USDC", amount: { from: "QUESTION", words: "10", fact: "" }, note: "" } },
  open_screen: { target: "LEAVE", draft: "" },
  money_options: { coin: "USDC", days: "NONE", cash: "NONE" },
  coin_facts: { coin: "boiler" }, mood: {}, look_back: { what: "HOW_BAD", coin: "XLM", amount: "NONE", share: "NONE", span: "ALL" },
  pool_facts: { pools: ["BOTH"], what: "ALL", amount: "NONE", move: "HALF" },
  note_wishes: { wishes: [{ message: "c_bcdfghjk_b", topic: "GOAL", part: { kind: "WHOLE_MESSAGE" } }] },
};

let world: World;
let api: Api;
beforeAll(async () => {
  world = await createWorld();
  api = await startApi(world, { tools: composeTools(world.db.pool, { ports: {} }) });
  await api.say("B", "the boiler is broken");
}, 90_000);
afterAll(async () => { await api?.close(); await world?.close(); });

const QUESTION = "split 60 between 4 and put 10 USDC aside";
async function turn(place: Place): Promise<string> {
  if (place === "a group question") return (await api.asks("A", `@sync ${QUESTION}`)).turnId;
  const made = place === "a catch-up"
    ? await api.call("A", "POST", `/v1/groups/${world.group}/assistant/catch-up`, { window: "LAST_200" })
    : await api.call("A", "POST", "/v1/assistant/turns", { groupId: place === "a private question" ? null : world.group, question: QUESTION });
  expect(made.body.turn, made.text).toBeTruthy();
  return made.body.turn.id;
}

describe.each(Object.keys(PLACES) as Place[])("%s", (place) => {
  const list: readonly string[] = PLACES[place];
  const others = TOOL_NAMES.filter((name): name is Exclude<ToolName, "context"> => !list.includes(name));

  it.each(others)("is ended when Claude asks for %s", async (name) => {
    for (const table of ["ai_turns", "ai_calls"]) await world.db.pool.query(`DELETE FROM ${table}`);
    world.claude.script([uses([name, INPUTS[name]])]);
    expect(await api.ended(await turn(place))).toMatchObject({ state: "FAILED", reason: "TOOL_UNKNOWN", answer: null });
    // Nothing the tool found went back to Claude.
    expect(world.claude.asked).toHaveLength(1);
    expect(world.claude.asked[0]!.body.tools.map((t) => t.name)).toEqual(list);
  });
});
