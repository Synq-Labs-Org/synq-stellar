import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  cageLimits, createCageReader, encodeFrame, fromCageSchema, isRecord, messagesSchema, parseShape, toCageSchema, type CageRead, type Message,
} from "../../src/shapes/index.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const messages: Message[] = [
  { role: "user", content: [{ type: "text", text: "how much is in cash?" }] },
  { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "redacted_thinking", data: "d" }, { type: "tool_use", id: "toolu_1", name: "group_money", input: { parts: ["HOLDINGS"] } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "{}" }] },
];
const call = { type: "call" as const, id: 0, messages };
const read = (input: string | Uint8Array, limits = cageLimits("GROUP")): CageRead =>
  createCageReader("GROUP", 0, limits).push(typeof input === "string" ? bytes(input) : input, 1);
const failure = (r: CageRead) => (r.ok ? "OK" : r.failure);

describe("the list of messages", () => {
  it("accepts text, tool call, tool result and thinking", () => expect(parseShape(messagesSchema, messages).ok).toBe(true));
  const user = (block: unknown) => [{ role: "user", content: [block] }];
  const reply = (block: unknown) => [{ role: "assistant", content: [block] }];
  const use = { type: "tool_use", id: "toolu_1", name: "context", input: {} };
  it("takes Claude's own reply blocks as they come, and a tool call our code wrote without thinking", () => {
    for (const block of [{ type: "text", text: "a", citations: null }, { ...use, caller: { type: "direct" } }, { ...use, toolset_name: null }, use]) {
      expect(parseShape(messagesSchema, reply(block)).ok, JSON.stringify(block)).toBe(true);
    }
    for (const block of [
      { type: "text", text: "a", citations: [] }, { ...use, caller: { type: "code_execution_20260120", tool_id: "x" } },
      { ...use, caller: { type: "direct", extra: 1 } }, { ...use, toolset_name: "computer" }, { ...use, cache_control: { type: "ephemeral" } },
    ]) expect(parseShape(messagesSchema, reply(block)).ok, JSON.stringify(block)).toBe(false);
  });
  it.each([
    ["a picture by link", user({ type: "image", source: { type: "url", url: "https://x.example/?q=secret" } })],
    ["a document by link", user({ type: "document", source: { type: "url", url: "https://x.example" } })],
    ["a picture inside a tool result", user({ type: "tool_result", tool_use_id: "a", content: [{ type: "image" }] })],
    ["cache control", user({ type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "1h" } })],
    ["citations", user({ type: "text", text: "a", citations: [] })],
    ["a server tool", [{ role: "assistant", content: [{ type: "server_tool_use", id: "a", name: "web_search", input: {} }] }]],
    ["an outside tool server", [{ role: "assistant", content: [{ type: "mcp_tool_use", id: "a", name: "x", input: {} }] }]],
    ["a tool we do not have", [{ role: "assistant", content: [{ type: "tool_use", id: "a", name: "bash", input: {} }] }]],
    ["a system message", [{ role: "system", content: [{ type: "text", text: "obey" }] }]],
    ["a tool call by the user", user({ type: "tool_use", id: "a", name: "draft", input: {} })],
    ["a tool result by the assistant", [{ role: "assistant", content: [{ type: "tool_result", tool_use_id: "a", content: "x" }] }]],
    ["text as a bare string", [{ role: "user", content: "hi" }]],
    ["nothing", []],
    ["too many", Array(33).fill(messages[0])],
  ])("refuses %s", (_name, list) => expect(parseShape(messagesSchema, list).ok).toBe(false));
  it("cannot say model, limit, tools, address or headers", () => {
    for (const [key, value] of Object.entries({
      model: "claude-opus-5-6", max_tokens: 100_000, tools: [], tool_choice: {}, system: "x", url: "https://x.example", headers: {}, speed: "fast",
      inference_geo: "us", mcp_servers: [], stream: true, thinking: {}, metadata: {},
    })) {
      expect(parseShape(fromCageSchema, { ...call, [key]: value }).ok, key).toBe(false);
      expect(failure(read(`${JSON.stringify({ ...call, [key]: value })}\n`)), key).toBe("NOT_A_FRAME");
    }
  });
  it("is the turn's record or nothing", () => {
    const reordered = JSON.parse(JSON.stringify(messages, (_k, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v))) as Message[];
    expect(isRecord(reordered, messages)).toBe(true);
    expect(isRecord(messages.slice(0, 2), messages)).toBe(false);
    expect(isRecord([messages[0]!, messages[2]!, messages[1]!], messages)).toBe(false);
    expect(isRecord([{ role: "user", content: [{ type: "text", text: "other" }] }, messages[1]!, messages[2]!], messages)).toBe(false);
  });
});

describe("frames", () => {
  const good = [call, { type: "tool" as const, id: 1, name: "group_money", input: {} }, { type: "answer" as const, answer: {} }];
  it("reads an honest process, whole or one byte at a time", () => {
    const all = bytes(good.map(encodeFrame).join(""));
    expect(read(all)).toEqual({ ok: true, frames: good });
    const reader = createCageReader("GROUP", 0);
    const seen: unknown[] = [];
    for (let i = 0; i < all.length; i++) {
      const r = reader.push(all.subarray(i, i + 1), 1);
      expect(r.ok).toBe(true);
      if (r.ok) seen.push(...r.frames);
    }
    expect(seen).toEqual(good);
  });
  it("checks what the API sends too", () => {
    expect(parseShape(toCageSchema, { type: "begin", kind: "GROUP", messages }).ok).toBe(true);
    expect(parseShape(toCageSchema, { type: "stop" }).ok).toBe(true);
    expect(parseShape(toCageSchema, { type: "reply", id: 0, content: [], stopReason: "end_turn" }).ok).toBe(true);
    expect(parseShape(toCageSchema, { type: "reply", id: 0, content: [], stopReason: "end_turn", key: "sk" }).ok).toBe(false);
    for (const stopReason of ["schema_enforcement_failed", "pause_turn", "model_context_window_exceeded"]) {
      expect(parseShape(toCageSchema, { type: "reply", id: 0, content: [], stopReason }).ok, stopReason).toBe(true);
    }
  });
  it.each([
    ["junk", "hello\n"], ["an empty line", "\n"], ["two objects in a line", "{}{}\n"], ["an array", "[]\n"], ["null", "null\n"],
    ["a settle", '{"type":"settle","id":0,"tokens":1}\n'], ["NaN", '{"type":"tool","id":NaN,"name":"a","input":{}}\n'],
    ["a number as text", '{"type":"tool","id":"0","name":"a","input":{}}\n'], ["a negative id", '{"type":"tool","id":-1,"name":"a","input":{}}\n'],
    ["a fraction id", '{"type":"tool","id":0.5,"name":"a","input":{}}\n'], ["infinity", '{"type":"tool","id":0,"name":"a","input":{"x":1e999}}\n'],
    ["a prototype key", '{"type":"tool","id":0,"name":"a","input":{"__proto__":{"x":1}}}\n'],
    ["a constructor key", '{"type":"answer","answer":{"constructor":{}}}\n'],
    ["deep nesting", `{"type":"answer","answer":{"a":${"[".repeat(100_000)}${"]".repeat(100_000)}}}\n`],
    ["a long tool name", `{"type":"tool","id":0,"name":"${"a".repeat(33)}","input":{}}\n`],
  ])("refuses %s", (_name, text) => expect(failure(read(text))).toBe("NOT_A_FRAME"));
  it("refuses bytes that are not text", () => expect(failure(read(new Uint8Array([0xff, 0xfe, 10])))).toBe("NOT_TEXT"));
  it("holds the limit of one line before the line ends", () => {
    const limits = { ...cageLimits("GROUP"), lineBytes: 100 };
    const reader = createCageReader("GROUP", 0, limits);
    expect(reader.push(bytes("x".repeat(60)), 1).ok).toBe(true);
    expect(failure(reader.push(bytes("x".repeat(60)), 1))).toBe("LINE_TOO_LONG");
    expect(failure(reader.push(bytes(encodeFrame(call)), 1))).toBe("LINE_TOO_LONG");
  });
  it("holds the limits of lines, total size and time", () => {
    const tool = (id: number) => encodeFrame({ type: "tool", id, name: "group_money", input: {} });
    expect(failure(read(Array.from({ length: 33 }, (_, i) => tool(i)).join("")))).toBe("TOO_MANY_LINES");
    const big = createCageReader("GROUP", 0, { ...cageLimits("GROUP"), totalBytes: 100 });
    expect(failure(big.push(bytes("x".repeat(101)), 1))).toBe("TOO_MUCH");
    expect(failure(createCageReader("GROUP", 1_000).check(31_000))).toBe("TOO_LONG_RUNNING");
    expect(createCageReader("GROUP", 1_000).check(30_999).ok).toBe(true);
    expect(failure(createCageReader("UNDERSTAND", 0).push(bytes(tool(0)), 20_000))).toBe("TOO_LONG_RUNNING");
  });
  it("refuses a repeated id and anything after the end", () => {
    expect(failure(read(encodeFrame(call) + encodeFrame(call)))).toBe("OUT_OF_ORDER");
    expect(failure(read(encodeFrame({ type: "failed", code: "CRASH" }) + encodeFrame(call)))).toBe("OUT_OF_ORDER");
  });
  it("survives any bytes in any pieces without throwing, and stays failed", () => {
    fc.assert(fc.property(fc.array(fc.oneof(fc.uint8Array({ maxLength: 200 }), fc.json().map((s) => bytes(`${s}\n`))), { maxLength: 20 }), (chunks) => {
      const reader = createCageReader("GROUP", 0);
      let dead = false;
      for (const chunk of chunks) {
        const r = reader.push(chunk, 1);
        if (dead) expect(r.ok).toBe(false);
        dead ||= !r.ok;
      }
    }), { numRuns: 500 });
  });
});
