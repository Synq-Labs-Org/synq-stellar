/**
 * The only file that touches Mastra: its agent loop, with the Anthropic adapter as the model. The adapter has no key
 * and no address; its `fetch` hands the request to the record and gets Claude's reply back. No memory, storage,
 * server, workflow of ours or telemetry is set up, and nothing is tried twice.
 */
import { createAnthropic } from "@ai-sdk/anthropic";
import { Agent } from "@mastra/core/agent";
import type { ProcessInputStepArgs } from "@mastra/core/processors";
import { createTool } from "@mastra/core/tools";
import { claudeSchema, TOOL_INPUTS, TURN_LIMITS, type Message, type ToolName, type TurnKind } from "@sync-stellar/assistant/shapes";
import { toolNames } from "./allowed.ts";
import type { Conversation, Reply } from "./conversation.ts";

/** Placeholders the adapter insists on. The API chooses the model and holds the key. */
const NOT_A_KEY = "no-key-in-the-cage";
const NOWHERE = "http://cage.invalid/v1";
const MODEL = "claude-haiku-5-5";

/** The shape the model is offered, without judging what it sent: the API judges every input and says what is wrong. */
const offered = (name: ToolName) => {
  const json = () => claudeSchema(TOOL_INPUTS[name]);
  return { "~standard": { version: 1 as const, vendor: "sync", validate: (value: unknown) => ({ value }), jsonSchema: { input: json, output: json } } };
};

/** The record's messages in the words Mastra takes. */
function forMastra(messages: readonly Message[]) {
  const called = new Map<string, string>();
  return messages.map((message) => {
    if (message.role === "assistant") {
      return {
        role: "assistant" as const,
        content: message.content.map((block) => {
          if (block.type === "text") return { type: "text" as const, text: block.text };
          if (block.type !== "tool_use") throw new Error("a block no turn begins with");
          called.set(block.id, block.name);
          return { type: "tool-call" as const, toolCallId: block.id, toolName: block.name, input: block.input };
        }),
      };
    }
    if (message.content.every((block) => block.type === "tool_result")) {
      return {
        role: "tool" as const,
        content: message.content.map((block) => ({
          type: "tool-result" as const, toolCallId: block.tool_use_id, toolName: called.get(block.tool_use_id)!,
          output: { type: "text" as const, value: block.content },
        })),
      };
    }
    return {
      role: "user" as const,
      content: message.content.map((block) => {
        if (block.type !== "text") throw new Error("a block no turn begins with");
        return { type: "text" as const, text: block.text };
      }),
    };
  });
}

/** Claude's reply as the adapter expects to receive it. */
const response = ({ content, stopReason }: Reply) => new Response(JSON.stringify({
  id: "msg_cage", type: "message", role: "assistant", model: MODEL, content, stop_reason: stopReason, stop_sequence: null,
  usage: { input_tokens: 0, output_tokens: 0 },
}), { headers: { "content-type": "application/json" } });

/**
 * Mastra gathers the replies of one run into one message and leaves out a block it already holds, so words or thinking
 * that a later reply repeats would be lost. Each reply is closed before the next request, so each stays its own.
 */
const keepRepliesApart = {
  id: "keep-replies-apart",
  processInputStep({ messageList, rotateResponseMessageId }: ProcessInputStepArgs) {
    for (const message of messageList.get.all.db()) {
      if (message.role !== "assistant") continue;
      const metadata = message.content.metadata as { mastra?: object } | undefined;
      message.content.metadata = { ...metadata, mastra: { ...metadata?.mastra, responseBoundary: true } };
    }
    rotateResponseMessageId?.();
  },
};

export async function runAgent(kind: TurnKind, begin: readonly Message[], conversation: Conversation): Promise<void> {
  const anthropic = createAnthropic({
    apiKey: NOT_A_KEY,
    baseURL: NOWHERE,
    fetch: async (_url, init) => response(await conversation.call((JSON.parse(String(init?.body)) as { messages: unknown }).messages)),
  });
  const tools = Object.fromEntries(toolNames(kind).map((name) => [name, createTool({
    id: name,
    description: name,
    inputSchema: offered(name),
    execute: async (_input, context) => conversation.tool(context.agent!.toolCallId),
  })]));
  const agent = new Agent({
    id: "sync", name: "sync", instructions: "", model: anthropic(MODEL), tools, maxRetries: 0, inputProcessors: [keepRepliesApart],
  });
  await agent.generate(forMastra(begin), {
    maxSteps: TURN_LIMITS[kind].requests, toolCallConcurrency: 1, maxProcessorRetries: 0, modelSettings: { maxRetries: 0 },
  });
}
