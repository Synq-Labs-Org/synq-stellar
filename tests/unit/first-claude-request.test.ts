/** Tests scripts/dev/first-claude-request.ts with a pretend transport (no network). LOCAL_UNIT. */
import { describe, expect, it } from "vitest";
import { CLAUDE_URL } from "../../apps/api/src/assistant/request.ts";
import { PRICES } from "../../packages/assistant/src/shapes/index.ts";
import { COUNT_TOKENS_URL, countTokensBody, runFirstClaudeRequest } from "../../scripts/dev/first-claude-request.ts";

const KEY = "sk-ant-fake-key-never-printed";

describe("first-claude-request script", () => {
  it("count sends only the fields count_tokens accepts, prints tokens beside bytes, and never prints the key", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const lines: string[] = [];
    const code = await runFirstClaudeRequest("count", {
      key: KEY,
      log: (line) => lines.push(line),
      transport: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ input_tokens: 4321 }), { status: 200 });
      },
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(COUNT_TOKENS_URL);
    expect(calls[0]!.init.redirect).toBe("manual");
    const sent = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["messages", "model", "system", "tools"]);
    expect(sent).not.toHaveProperty("max_tokens");
    expect(sent).not.toHaveProperty("output_config");
    const output = lines.join("\n");
    expect(output).toContain("status: 200");
    expect(output).toContain("input_tokens: 4321");
    expect(output).toContain("bytes (messages body):");
    expect(output).toContain("bytes (count_tokens body):");
    expect(output).not.toContain(KEY);
  });

  it("count prints the whole error body on non-200 while redacting the key", async () => {
    const lines: string[] = [];
    const code = await runFirstClaudeRequest("count", {
      key: KEY,
      log: (line) => lines.push(line),
      transport: async () => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `bad ${KEY}` } }), { status: 400 }),
    });
    expect(code).toBe(1);
    const output = lines.join("\n");
    expect(output).toContain("status: 400");
    expect(output).toContain("invalid_request_error");
    expect(output).not.toContain(KEY);
  });

  it("one sends exactly one request even on 529 and prints the whole error", async () => {
    let sent = 0;
    const lines: string[] = [];
    const code = await runFirstClaudeRequest("one", {
      key: KEY,
      log: (line) => lines.push(line),
      transport: async (url) => {
        sent++;
        expect(url).toBe(CLAUDE_URL);
        return new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "try again later" } }), { status: 529 });
      },
    });
    expect(code).toBe(1);
    expect(sent).toBe(1);
    const output = lines.join("\n");
    expect(output).toContain("status: 529");
    expect(output).toContain("overloaded_error");
    expect(output).toContain("try again later");
    expect(output).not.toContain(KEY);
  });

  it("one reports stop reason, block types, usage, cost, seconds, readReply and checkAnswer", async () => {
    let sent = 0;
    const lines: string[] = [];
    const code = await runFirstClaudeRequest("one", {
      key: KEY,
      log: (line) => lines.push(line),
      transport: async (_url, init) => {
        sent++;
        const body = JSON.parse(String(init?.body)) as { messages: { content: { content?: string }[] }[] };
        const packed = JSON.parse(body.messages[2]!.content[0]!.content!) as { messages: { ref: string }[] };
        const answer = JSON.stringify({ outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "QUOTE", message: packed.messages[0]!.ref }], unknown: [], buttons: [] });
        return new Response(JSON.stringify({
          id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
          content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: answer }],
          usage: { input_tokens: 1_000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        }), { status: 200 });
      },
    });
    expect(code).toBe(0);
    expect(sent).toBe(1);
    const output = lines.join("\n");
    expect(output).toContain("status: 200");
    expect(output).toContain("stop_reason: end_turn");
    expect(output).toContain('block_types: ["thinking","text"]');
    const haiku = PRICES["claude-haiku-5-5"];
    const expectedNano = 1_000n * haiku.input + 200n * haiku.output;
    expect(output).toContain(`cost: ${expectedNano} nano-USD ($${(Number(expectedNano) / 1_000_000_000).toFixed(6)})`);
    expect(output).toContain("readReply accepted: true");
    expect(output).toContain("checkAnswer passed: true");
    expect(output).toContain("QUOTE");
    expect(output).not.toContain(KEY);
  });

  it("one reports readReply refusal with unfit field name and still prints usage and cost", async () => {
    const lines: string[] = [];
    const code = await runFirstClaudeRequest("one", {
      key: KEY,
      log: (line) => lines.push(line),
      transport: async () => new Response(JSON.stringify({
        id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
        content: [{ type: "text", text: "{}", new_field: 1 }],
        usage: { input_tokens: 500, output_tokens: 100 },
      }), { status: 200 }),
    });
    expect(code).toBe(1);
    const output = lines.join("\n");
    expect(output).toContain("readReply accepted: false (REQUEST_REFUSED content.text.new_field)");
    const haiku = PRICES["claude-haiku-5-5"];
    const expectedNano = 500n * haiku.input + 100n * haiku.output;
    expect(output).toContain(`cost: ${expectedNano} nano-USD ($${(Number(expectedNano) / 1_000_000_000).toFixed(6)})`);
    expect(output).not.toContain(KEY);
  });

  it("countTokensBody drops fields outside count_tokens", () => {
    const stripped = JSON.parse(countTokensBody(JSON.stringify({
      model: "m", system: [], tools: [], messages: [], max_tokens: 100, output_config: {}, cache_control: { type: "ephemeral" },
    }))) as Record<string, unknown>;
    expect(Object.keys(stripped).sort()).toEqual(["messages", "model", "system", "tools"]);
  });
});
