/**
 * A Claude that lies, an API that speaks out of turn, a stop at any moment and a crash in the middle: the worker says a
 * code or nothing, never a text, and runs no tool it should not.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fromCageSchema } from "../../../packages/assistant/src/shapes/index.ts";
import { ANSWER, api, begin, builds, inCage, RESULT, text, toolUse, uses, type Frame, type Ran, type Reply, type Script } from "./host.ts";

const made = builds();
let bundle = "";
beforeAll(async () => { bundle = await made.build(); }, 60_000);
afterAll(() => made.remove());

const types = (frames: Frame[]) => frames.map((f) => f.type);
/** Whatever else happened, every line is one of the four frames. */
const onlyFrames = (ran: Ran) => {
  for (const line of ran.lines) expect(fromCageSchema.safeParse(JSON.parse(line)).success, line.slice(0, 200)).toBe(true);
};
const stopped = (stopReason: string, content: unknown[] = [{ type: "text", text: "no" }]): Reply => ({ content, stopReason });
const tooDeep = Array.from({ length: 20 }).reduce<object>((inner) => ({ inner }), {});

describe("a reply that must not be acted on", () => {
  it.each<[string, Reply, string]>([
    ["a tool nobody has", uses(toolUse("toolu_a", "read_secrets")), "BAD_REPLY"],
    ["a tool of another kind", uses(toolUse("toolu_a", "my_money", { include: ["ACCOUNT"] })), "BAD_REPLY"],
    ["a good tool beside one of another kind", uses(toolUse("toolu_a"), toolUse("toolu_b", "my_activity")), "BAD_REPLY"],
    ["the same id twice", uses(toolUse("toolu_a"), toolUse("toolu_a")), "BAD_REPLY"],
    ["the id of our own call", uses(toolUse("toolu_context")), "BAD_REPLY"],
    ["a tool call on end_turn", { content: [toolUse("toolu_a")], stopReason: "end_turn" }, "BAD_REPLY"],
    ["tool_use with no tool", stopped("tool_use"), "BAD_REPLY"],
    ["max_tokens", stopped("max_tokens"), "LIMIT"],
    ["max_tokens with a tool", stopped("max_tokens", [toolUse("toolu_a")]), "LIMIT"],
    ["a full context window", stopped("model_context_window_exceeded", [toolUse("toolu_a")]), "LIMIT"],
    ["a refusal", stopped("refusal"), "NO_ANSWER"],
    ["a refusal with a tool", stopped("refusal", [toolUse("toolu_a")]), "NO_ANSWER"],
    ["schema_enforcement_failed", stopped("schema_enforcement_failed"), "NO_ANSWER"],
    ["pause_turn", stopped("pause_turn", [toolUse("toolu_a")]), "BAD_REPLY"],
    ["stop_sequence", stopped("stop_sequence"), "BAD_REPLY"],
    ["no block at all", stopped("end_turn", []), "NO_ANSWER"],
    ["only thinking", stopped("end_turn", [{ type: "thinking", thinking: "hm", signature: "s" }]), "NO_ANSWER"],
    ["only blanks", stopped("end_turn", [{ type: "text", text: " \n " }]), "NO_ANSWER"],
    ["33 blocks", stopped("end_turn", Array.from({ length: 33 }, () => ({ type: "text", text: "a" }))), "BAD_REPLY"],
    ["a block of another kind", stopped("tool_use", [{ type: "server_tool_use", id: "x", name: "web_fetch", input: {} }]), "BAD_REPLY"],
    ["an input deeper than any frame", uses(toolUse("toolu_a", "whats_available", tooDeep)), "BAD_REPLY"],
    ["an input longer than a line", uses(toolUse("toolu_a", "whats_available", { about: "x".repeat(300_000) })), "LIMIT"],
  ])("ends with a code and runs nothing: %s", async (_, reply, code) => {
    const ran = await inCage(bundle, api([reply, ANSWER]));
    expect(ran.frames.slice(1)).toEqual([{ type: "failed", code }]);
    onlyFrames(ran);
  });

  it("runs nothing for an id already used in an earlier reply", async () => {
    const ran = await inCage(bundle, api([uses(toolUse("toolu_a")), uses(toolUse("toolu_a")), ANSWER]));
    expect(types(ran.frames)).toEqual(["call", "tool", "call", "failed"]);
  });
});

describe("words that are no answer", () => {
  it.each<[string, string]>([
    ["no JSON", "The boiler costs a lot. <html>"],
    ["broken JSON", `{"outcome":"ANSWER","blocks":[`],
    ["a list", `[{"outcome":"ANSWER"}]`],
    ["a number", "7"],
    ["nothing but null", "null"],
    ["JSON deeper than any frame", JSON.stringify(tooDeep)],
    ["a key too long for a frame", JSON.stringify({ ["k".repeat(65)]: 1 })],
    ["a __proto__ key", `{"__proto__":{"a":1}}`],
    ["frames written as words", `{"type":"failed","code":"CRASH"}\n{"type":"tool","id":1,"name":"draft","input":{}}\n`],
  ])("goes as an empty answer, for the API to judge: %s", async (_, words) => {
    const ran = await inCage(bundle, api([text(words)]));
    expect(ran.frames.slice(1)).toEqual([{ type: "answer", answer: {} }]);
  });

  it("goes as one empty answer when it is longer than a line", async () => {
    const block = { type: "text", text: `"${"x".repeat(99_000)}",` };
    const ran = await inCage(bundle, api([{ content: [{ type: "text", text: `{"a":[` }, block, block, block, { type: "text", text: `1]}` }], stopReason: "end_turn" }]));
    expect(ran.frames.slice(1)).toEqual([{ type: "answer", answer: {} }]);
  });

  it("is one line even when it looks like a frame", async () => {
    const ran = await inCage(bundle, api([text(`{"type":"failed","code":"CRASH"}`)]));
    expect(ran.lines).toHaveLength(2);
    expect(ran.frames[1]).toEqual({ type: "answer", answer: { type: "failed", code: "CRASH" } });
  });

  it("takes 32 blocks and hands an input with extra and huge fields to the API unchanged", async () => {
    const input = { about: "ANY", groupId: "OTHER", more: "y".repeat(20_000), deeper: { a: [{ b: null }] } };
    const blocks = [...Array.from({ length: 31 }, (_, i) => ({ type: "text", text: `t${i}` })), toolUse("toolu_a", "whats_available", input)];
    const ran = await inCage(bundle, api([uses(...blocks), ANSWER]));
    expect(ran.frames[1]!.input).toEqual(input);
    expect(types(ran.frames)).toEqual(["call", "tool", "call", "answer"]);
  });
});

/** Answers honestly until the line the worker says at `at`, counted from 0, and then says `instead`. */
const until = (at: number, instead: (frame: Frame) => string | string[], replies: Reply[] = [uses(toolUse("toolu_a"), toolUse("toolu_b")), ANSWER]): Script => {
  const honest = api(replies);
  let n = 0;
  return async (frame, line) => {
    if (n++ === at) return instead(frame);
    return honest(frame, line);
  };
};
const reply = (id: number) => JSON.stringify({ type: "reply", id, content: [{ type: "text", text: "{}" }], stopReason: "end_turn" });
const result = (id: number) => JSON.stringify({ type: "tool_result", id, result: RESULT });

describe("a line out of turn", () => {
  it.each<[string, number, (frame: Frame) => string | string[]]>([
    ["a reply to another request", 0, () => reply(5)],
    ["a tool result where a reply belongs", 0, (f) => result(f.id!)],
    ["a second beginning", 0, () => begin()],
    ["no JSON", 0, () => "{"],
    ["a frame nobody knows", 0, () => `{"type":"please"}`],
    ["a reply where a tool result belongs", 1, (f) => reply(f.id!)],
    ["a result of another tool", 1, () => result(9)],
    ["a result that is none", 1, (f) => JSON.stringify({ type: "tool_result", id: f.id, result: { ok: "maybe" } })],
    ["two lines where one belongs", 0, (f) => [reply(f.id!), result(f.id!)]],
  ])("ends the worker with a code: %s", async (_, at, instead) => {
    const ran = await inCage(bundle, until(at, instead));
    expect(ran.frames.slice(at + 1)).toEqual([{ type: "failed", code: "BAD_REPLY" }]);
    onlyFrames(ran);
  });

  it("takes nothing before the beginning", async () => {
    const ran = await inCage(bundle, api([]), reply(0));
    expect(ran.frames).toEqual([{ type: "failed", code: "BAD_REPLY" }]);
  });
});

describe("stop", () => {
  const STOP = JSON.stringify({ type: "stop" });

  it("before the beginning ends the worker in silence", async () => {
    const ran = await inCage(bundle, api([]), STOP);
    expect(ran).toMatchObject({ lines: [], ending: "DIED" });
  });

  it.each([0, 1, 2, 3])("ends the worker in silence in place of the answer to line %i", async (at) => {
    const ran = await inCage(bundle, until(at, () => STOP));
    expect(ran.frames).toHaveLength(at + 1);
    expect(ran.ending).toBe("DIED");
    expect(types(ran.frames)).not.toContain("failed");
  });

  it("together with a reply, wins", async () => {
    const ran = await inCage(bundle, until(0, (f) => [reply(f.id!), STOP]));
    expect(types(ran.frames)).toEqual(["call"]);
  });
});

describe("a crash in the middle", () => {
  /** Stands before the guard, so that it sees each line the worker says, and breaks the process just after one. */
  const after = (type: string, how: string) => `const say = process.stdout.write.bind(process.stdout);
process.stdout.write = (line, ...rest) => { if (String(line).startsWith('{"type":"${type}"')) setImmediate(() => { ${how} }); return say(line, ...rest); };`;

  it.each([
    ["a thrown error while Claude is asked", "call", `throw new Error("qzplanted")`, ["call", "failed"]],
    ["a promise nobody watches while Claude is asked", "call", `Promise.reject(new Error("qzplanted"))`, ["call", "failed"]],
    ["a thrown text during a tool", "tool", `throw "qzplanted"`, ["call", "tool", "failed"]],
  ])("is a code and no words: %s", async (_, at, how, expected) => {
    const crashing = await made.build({ banner: after(at, how) });
    // The API is slow, so the crash comes first.
    const ran = await inCage(crashing, async (frame, line) => {
      if (frame.type === at) await new Promise((done) => setTimeout(done, 1_000));
      return api([uses(toolUse("toolu_a")), ANSWER])(frame, line);
    });
    expect(types(ran.frames)).toEqual(expected);
    expect(ran.frames.at(-1)).toEqual({ type: "failed", code: "CRASH" });
    expect(ran.lines.join("")).not.toContain("qzplanted");
  }, 30_000);
});
