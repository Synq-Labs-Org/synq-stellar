/** The built worker in the real cage: what it asks of the API, in which order, and that the record goes back as it came. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isRecord, offeredTools, TURN_LIMITS, type Message, type TurnKind } from "../../../packages/assistant/src/shapes/index.ts";
import { toolNames } from "../src/allowed.ts";
import { ANSWER, api, begin, builds, inCage, opening, RESULT, text, toolUse, uses, type Frame, type Reply } from "./host.ts";

const made = builds();
let bundle = "";
beforeAll(async () => { bundle = await made.build(); }, 60_000);
afterAll(() => made.remove());

const types = (frames: Frame[]) => frames.map((f) => f.type);
const calls = (frames: Frame[]) => frames.filter((f) => f.type === "call");
const results = (given: [string, unknown][]): Message =>
  ({ role: "user", content: given.map(([tool_use_id, result]) => ({ type: "tool_result", tool_use_id, content: JSON.stringify(result) })) });

describe("one question", () => {
  it("is answered without a tool", async () => {
    const ran = await inCage(bundle, api([text(`{"outcome":"ANSWER","blocks":[]}`)]));
    expect(ran.frames).toEqual([{ type: "call", id: 0, messages: opening() }, { type: "answer", answer: { outcome: "ANSWER", blocks: [] } }]);
    expect(ran.ending).toBe("DIED");
  });

  it("runs one tool and asks again with exactly the record", async () => {
    const use = toolUse("toolu_a");
    const ran = await inCage(bundle, api([uses(use), ANSWER]));
    expect(types(ran.frames)).toEqual(["call", "tool", "call", "answer"]);
    expect(ran.frames[1]).toEqual({ type: "tool", id: 1, name: "whats_available", input: { about: "ANY" } });
    const record: Message[] = [...opening(), { role: "assistant", content: [use as never] }, results([["toolu_a", RESULT]])];
    expect(ran.frames[2]!.id).toBe(2);
    expect(isRecord(ran.frames[2]!.messages!, record)).toBe(true);
  });

  it("runs two tools of one reply one after the other, and answers both in one message in their order", async () => {
    const first = toolUse("toolu_a", "group_money", { parts: ["SHARES"] });
    const second = toolUse("toolu_b", "group_rules", { part: "IN_FORCE", rule: "NONE" });
    // Words between the calls make Mastra split the reply into two steps; the record stays one reply.
    const reply = uses({ type: "text", text: "\n\n" }, first, { type: "text", text: "and then " }, second);
    const given = (frame: Frame) => ({ ...RESULT, more: frame.name === "group_rules" });
    const ran = await inCage(bundle, api([reply, ANSWER], given));
    expect(types(ran.frames)).toEqual(["call", "tool", "tool", "call", "answer"]);
    expect(ran.frames.slice(1, 3).map((f) => [f.id, f.name, f.input])).toEqual([[1, "group_money", first.input], [2, "group_rules", second.input]]);
    const record: Message[] = [
      ...opening(), { role: "assistant", content: reply.content as never }, results([["toolu_a", RESULT], ["toolu_b", { ...RESULT, more: true }]]),
    ];
    expect(isRecord(ran.frames[3]!.messages!, record)).toBe(true);
    expect(ran.frames[3]!.messages).toEqual(record);
  });

  it.each<[string, unknown]>([
    ["the same words", { type: "text", text: "Looking." }],
    ["the same thinking", { type: "thinking", thinking: "same", signature: "sig" }],
    ["the same redacted thinking", { type: "redacted_thinking", data: "x" }],
  ])("goes on when a later reply repeats %s", async (_, block) => {
    const replies = [uses(block, toolUse("toolu_a"), block), uses(block, toolUse("toolu_b")), uses(toolUse("toolu_c")), ANSWER];
    const ran = await inCage(bundle, api(replies));
    expect(types(ran.frames)).toEqual(["call", "tool", "call", "tool", "call", "tool", "call", "answer"]);
    expect(ran.frames.at(-2)!.messages!.filter((m) => m.role === "assistant").map((m) => m.content)).toEqual([
      opening()[1]!.content, ...replies.slice(0, 3).map((r) => r.content),
    ]);
  });

  it("takes the same call twice as two tools with their own results", async () => {
    let n = 0;
    const ran = await inCage(bundle, api([uses(toolUse("toolu_a"), toolUse("toolu_b")), ANSWER], () => ({ ...RESULT, more: n++ === 0 })));
    const sent = ran.frames[3]!.messages!.at(-1)!;
    expect(sent).toEqual(results([["toolu_a", { ...RESULT, more: true }], ["toolu_b", RESULT]]));
  });

  it("sends thinking, signatures and results back byte for byte", async () => {
    const content = [
      { signature: "EqQBCkgIBRABGAIiQL8s+/==", type: "thinking", thinking: "  Let me see \u00e9\u{1f9fe} \"<b>\"\n\ttwice  " },
      { type: "redacted_thinking", data: "EmwKAhgBEgy3va3pzix/LafPsn4=" },
      { type: "text", text: "I will look.  \n", citations: null },
      { type: "tool_use", id: "toolu_a", name: "group_chat", input: { search: "z a \u00df", limit: 50, before: "" }, caller: { type: "direct" }, toolset_name: null },
      { type: "thinking", thinking: "", signature: "c2Vjb25k" },
      toolUse("toolu_b", "work_out", { sum: { do: "ADD", amounts: [] } }),
    ];
    const result = { more: false, ok: true, draft: null, people: [], passages: [], messages: [], facts: [] };
    const ran = await inCage(bundle, api([{ content, stopReason: "tool_use" }, ANSWER], () => result));
    const second = ran.lines.filter((l) => l.startsWith(`{"type":"call"`))[1]!;
    expect(second).toContain(JSON.stringify(content));
    expect(second).toContain(JSON.stringify(JSON.stringify(result)));
  });

  it("asks at most as often as the kind allows, and says it is the limit", async () => {
    const asked = (kind: TurnKind, last: Reply) => Array.from({ length: TURN_LIMITS[kind].requests }, (_, i) =>
      (i === TURN_LIMITS[kind].requests - 1 ? last : uses(toolUse(`toolu_${i}`, "group_money", { parts: ["SHARES"] }))));
    for (const kind of ["GROUP", "CATCH_UP"] as const) {
      const done = await inCage(bundle, api(asked(kind, ANSWER)), begin(kind));
      expect([calls(done.frames).length, done.frames.at(-1)!.type]).toEqual([TURN_LIMITS[kind].requests, "answer"]);
      const over = await inCage(bundle, api(asked(kind, uses(toolUse("toolu_last", "group_money", { parts: ["SHARES"] })))), begin(kind));
      expect(calls(over.frames)).toHaveLength(TURN_LIMITS[kind].requests);
      expect(over.frames.at(-1)).toEqual({ type: "failed", code: "LIMIT" });
    }
  }, 30_000);

  it("runs at most as many tools as the kind allows", async () => {
    for (const kind of ["GROUP", "CATCH_UP"] as const) {
      const tooMany = Array.from({ length: TURN_LIMITS[kind].toolCalls + 1 }, (_, i) => toolUse(`toolu_${i}`, "group_money", { parts: ["SHARES"] }));
      const ran = await inCage(bundle, api([uses(...tooMany), ANSWER]), begin(kind));
      expect(ran.frames.filter((f) => f.type === "tool")).toHaveLength(TURN_LIMITS[kind].toolCalls);
      expect(ran.frames.at(-1)).toEqual({ type: "failed", code: "LIMIT" });
    }
  });

  it("knows every tool the API can offer with every switch on, so that none it offers ends a turn", () => {
    const all = { money_options: true, coin_facts: true, mood: true, look_back: true, pool_facts: true, draft: true };
    for (const [kind, place] of [["GROUP", "GROUP"], ["PRIVATE", "PRIVATE"], ["PRIVATE", "PRIVATE_ABOUT_GROUP"], ["CATCH_UP", "CATCH_UP"]] as const) {
      expect(toolNames(kind), place).toEqual(expect.arrayContaining([...offeredTools(place, all)]));
    }
  });

  it.each(["GROUP", "PRIVATE", "CATCH_UP"] as const)("offers every tool of a %s turn and passes any input on for the API to judge", async (kind) => {
    const names = [...toolNames(kind)];
    for (let from = 0; from < names.length; from += TURN_LIMITS[kind].toolCalls) {
      const some = names.slice(from, from + TURN_LIMITS[kind].toolCalls);
      const blocks = some.map((name, i) => toolUse(`toolu_${from + i}`, name, { not: "its shape", deep: { er: [1, null] } }));
      const ran = await inCage(bundle, api([uses(...blocks), ANSWER]), begin(kind));
      expect(ran.frames.filter((f) => f.type === "tool").map((f) => [f.name, f.input])).toEqual(some.map((name) => [name, blocks[0]!.input]));
      expect(ran.frames.at(-1)!.type).toBe("answer");
    }
  }, 30_000);

  it("reads wishes in an understanding turn, with no tool", async () => {
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "I want to save for a boiler." }] }];
    const wishes = { wishes: [{ message: "m_ab_cd", topic: "GOAL", part: { kind: "WHOLE_MESSAGE" } }] };
    const ran = await inCage(bundle, api([text(JSON.stringify(wishes))]), begin("UNDERSTAND", messages));
    expect(ran.frames).toEqual([{ type: "call", id: 0, messages }, { type: "answer", answer: wishes }]);
    const tried = await inCage(bundle, api([uses(toolUse("toolu_a"))]), begin("UNDERSTAND", messages));
    expect(types(tried.frames)).toEqual(["call", "failed"]);
  });
});
