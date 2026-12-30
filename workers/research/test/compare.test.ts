/** What the comparison lets pass, and that it says no to anything lost, added, changed or moved. */
import { describe, expect, it } from "vitest";
import type { Message } from "../../../packages/assistant/src/shapes/index.ts";
import { sameConversation } from "../src/compare.ts";
import { opening } from "./host.ts";

const think = { type: "thinking", thinking: "hm", signature: "sig" } as const;
const words = { type: "text", text: "Looking. " } as const;
const one = { type: "tool_use" as const, id: "a", name: "group_money" as const, input: { parts: ["SHARES"], n: 1 } };
const two = { type: "tool_use" as const, id: "b", name: "explain" as const, input: { topics: ["x"] } };
const tail = { type: "text", text: "after" } as const;
const result = (id: string, content = `{"ok":true,"n":1}`) => ({ type: "tool_result", tool_use_id: id, content }) as const;
const reply: Message = { role: "assistant", content: [think, words, one, two, tail] };
const answers: Message = { role: "user", content: [result("a"), result("b")] };
const record: Message[] = [...opening(), reply, answers];

/** The adapter's messages: the record's opening, then these. */
const asked = (...then: unknown[]) => [...opening(), ...then];
const assistant = (...content: unknown[]) => ({ role: "assistant", content });
const user = (...content: unknown[]) => ({ role: "user", content });

describe("the same conversation", () => {
  it.each([
    ["as it stands", asked(reply, answers)],
    ["cut into one step for each result", asked(assistant(think, words, one), user(result("a")), assistant(two), user(result("b")), assistant(tail))],
    ["with keys sorted and blanks dropped", asked(
      assistant(think, { type: "text", text: "Looking." }, { ...one, input: { n: 1, parts: ["SHARES"] } }, { type: "text", text: "\n" }, two, tail),
      user(result("a", `{"n":1,"ok":true}`), result("b")),
    )],
  ])("is taken %s", (_, list) => {
    expect(sameConversation(list, record)).toBe(true);
  });
});

describe("another conversation", () => {
  it.each([
    ["no list", "messages"],
    ["a thought left out", asked(assistant(words, one, two, tail), answers)],
    ["words left out", asked(assistant(think, one, two, tail), answers)],
    ["words changed", asked(assistant(think, { type: "text", text: "Sending." }, one, two, tail), answers)],
    ["words added", asked(assistant(think, words, one, two, tail, words), answers)],
    ["another signature", asked(assistant({ ...think, signature: "gis" }, words, one, two, tail), answers)],
    ["another input", asked(assistant(think, words, { ...one, input: { parts: ["DEBT"], n: 1 } }, two, tail), answers)],
    ["another name", asked(assistant(think, words, { ...one, name: "my_money" }, two, tail), answers)],
    ["another id", asked(assistant(think, words, { ...one, id: "c" }, two, tail), answers)],
    ["the calls turned round", asked(assistant(think, words, two, one, tail), answers)],
    ["the results turned round", asked(reply, user(result("b"), result("a")))],
    ["a result left out", asked(reply, user(result("a")))],
    ["a result changed", asked(reply, user(result("a", `{"ok":true,"n":2}`), result("b")))],
    ["a result marked as an error", asked(reply, user({ ...result("a"), is_error: true }, result("b")))],
    ["a result before its call", asked(assistant(think, words), user(result("a")), assistant(one, two, tail), user(result("b")))],
    ["words as the other speaker", asked(assistant(think), user(words), assistant(one, two, tail), answers)],
    ["something said after", asked(reply, answers, user(words))],
    ["a block of another kind", asked(assistant(think, words, one, two, tail, { type: "image" }), answers)],
    ["the opening left out", [reply, answers]],
  ])("is refused: %s", (_, list) => {
    expect(sameConversation(list, record)).toBe(false);
  });

  it("is refused when a result stands after the next reply has begun", () => {
    const next: Message[] = [...record, { role: "assistant", content: [{ type: "text", text: "next" }] }, { role: "user", content: [{ type: "text", text: "go" }] }];
    const late = asked(assistant(think, words, one, two, tail), user(result("a")), assistant({ type: "text", text: "next" }), user(result("b")), user({ type: "text", text: "go" }));
    expect(sameConversation(late, next)).toBe(false);
  });
});
