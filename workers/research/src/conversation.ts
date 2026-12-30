/**
 * One turn's record and the only two things that leave: a request for Claude with exactly that record, and a tool
 * Claude called. Every reply is judged here before Mastra sees it, since Mastra runs tools whatever the stop reason
 * says and makes up a result for a tool it does not have. Whatever is wrong ends the process.
 */
import {
  CAGE_LIMITS, TURN_LIMITS, type FromCage, type Message, type ToCage, type ToolResult, type TurnKind,
} from "@sync-stellar/assistant/shapes";
import { toolNames } from "./allowed.ts";
import type { Channel } from "./channel.ts";
import { sameConversation } from "./compare.ts";
import { fail, type FailureCode } from "./guard.ts";

export type Reply = Extract<ToCage, { type: "reply" }>;
type Block = Reply["content"][number];
type ToolUse = Extract<Block, { type: "tool_use" }>;

/** Why a reply that stopped like this gives no answer. The API ends such a turn itself, before it reaches us. */
const STOPPED: Partial<Record<Reply["stopReason"], FailureCode>> = {
  max_tokens: "LIMIT", model_context_window_exceeded: "LIMIT",
  refusal: "NO_ANSWER", schema_enforcement_failed: "NO_ANSWER",
  pause_turn: "BAD_REPLY", stop_sequence: "BAD_REPLY",
};

/** The process is ending: whoever waits for this waits for ever, so nothing more is done. */
const stop = (code: FailureCode): Promise<never> => {
  fail(code);
  return new Promise<never>(() => {});
};

export function createConversation(channel: Channel, kind: TurnKind, begin: readonly Message[]) {
  const limits = TURN_LIMITS[kind];
  const names: ReadonlySet<string> = new Set(toolNames(kind));
  const record: Message[] = [...begin];
  const ids = new Set(begin.flatMap((m) => m.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : []))));
  /** One counter for `call` and `tool`. */
  let nextId = 0;
  let requests = 0;
  let toolCalls = 0;
  let uses: ToolUse[] = [];
  let started = new Map<string, Promise<ToolResult>>();
  let results: Extract<Message, { role: "user" }>["content"] = [];
  let asking = false;
  let queue: Promise<unknown> = Promise.resolve();
  let finished: string | null = null;

  const judge = ({ content, stopReason }: Reply): FailureCode | null => {
    const stopped = STOPPED[stopReason];
    if (stopped) return stopped;
    const called = content.filter((block): block is ToolUse => block.type === "tool_use");
    if ((stopReason === "tool_use") !== called.length > 0) return "BAD_REPLY";
    for (const use of called) {
      if (!names.has(use.name) || ids.has(use.id)) return "BAD_REPLY";
      ids.add(use.id);
    }
    if (stopReason === "end_turn" && !content.some((b) => b.type === "text" && b.text.trim() !== "")) return "NO_ANSWER";
    return null;
  };

  /** A longer line than the API reads would end the turn there with a reason that says less. */
  const fits = (frame: FromCage): boolean => Buffer.byteLength(JSON.stringify(frame)) < CAGE_LIMITS.lineBytes;

  const run = async (use: ToolUse): Promise<ToolResult> => {
    if (toolCalls >= limits.toolCalls) return stop("LIMIT");
    toolCalls++;
    const id = nextId++;
    const frame: FromCage = { type: "tool", id, name: use.name, input: use.input };
    if (!fits(frame)) return stop("LIMIT");
    const line = await channel.next(frame);
    if (line.type !== "tool_result" || line.id !== id) return stop("BAD_REPLY");
    // All results of one reply go back in one message, in the order of its calls.
    results.push({ type: "tool_result", tool_use_id: use.id, content: JSON.stringify(line.result) });
    if (results.length === uses.length) record.push({ role: "user", content: results });
    return line.result;
  };

  return {
    get finished(): string | null { return finished; },
    get spent(): boolean { return requests >= limits.requests; },

    /** `asked` is the list the adapter built. It is only compared: what goes out is the record. */
    async call(asked: unknown): Promise<Reply> {
      // One request at a time, and a record that ends in Claude's words has nothing for it to answer: a tool is
      // missing, or this is a second try.
      if (asking || finished !== null || record.at(-1)?.role !== "user") return stop("BAD_REPLY");
      if (requests >= limits.requests) return stop("LIMIT");
      if (!sameConversation(asked, record)) return stop("BAD_REPLY");
      asking = true;
      requests++;
      const id = nextId++;
      const frame: FromCage = { type: "call", id, messages: record };
      if (!fits(frame)) return stop("LIMIT");
      const line = await channel.next(frame);
      if (line.type !== "reply" || line.id !== id) return stop("BAD_REPLY");
      const wrong = judge(line);
      if (wrong) return stop(wrong);
      asking = false;
      record.push({ role: "assistant", content: line.content });
      uses = line.content.filter((block): block is ToolUse => block.type === "tool_use");
      started = new Map();
      results = [];
      if (uses.length === 0) finished = line.content.findLast((b) => b.type === "text")?.text ?? "";
      return line;
    },

    /** Frames go out one at a time, in the order of Claude's blocks, however the tools are started. */
    tool(toolUseId: string): Promise<ToolResult> {
      for (const use of uses) {
        let result = started.get(use.id);
        if (!result) {
          result = queue.then(() => run(use));
          queue = result;
          started.set(use.id, result);
        }
        if (use.id === toolUseId) return result;
      }
      return stop("BAD_REPLY");
    },
  };
}
export type Conversation = ReturnType<typeof createConversation>;
