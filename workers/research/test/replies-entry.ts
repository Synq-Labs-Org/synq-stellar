/**
 * Bundled into the cage by `replies.test.ts`, so Mastra and the Anthropic adapter never load in the vitest process.
 * First proves inside the child that `.secrets` and the network are unreachable, then runs the property test.
 */
import fc from "fast-check";
import { isRecord, TURN_LIMITS, type FromCage, type Message, type ToCage } from "../../../packages/assistant/src/shapes/index.ts";
import { runAgent } from "../src/agent.ts";
import { createConversation, type Reply } from "../src/conversation.ts";

declare global {
  var __syncTestFail: ((code: string) => void) | undefined;
}

interface Job {
  readonly secretPath: string;
  readonly port: number;
  readonly numRuns: number;
  readonly seed: number;
}

const RESULT = { ok: true as const, facts: [], messages: [], passages: [], people: [], draft: null, more: false };
const toolUse = (id: string, name = "whats_available", input: object = { about: "ANY" }) =>
  ({ type: "tool_use", id, name, input, caller: { type: "direct" } });
const opening = (question = "what about the boiler?", context = `{"ok":true,"messages":[]}`): Message[] => [
  { role: "user", content: [{ type: "text", text: question }] },
  { role: "assistant", content: [{ type: "tool_use", id: "toolu_context", name: "context", input: {} }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_context", content: context }] },
];

// Few different words, so that blocks repeat within a reply and from one reply to the next.
const words = fc.constantFrom("Looking.", "Looking.  ", "a", " ", "\n\n", "{}", "é\u{1f9fe}", "**b** <c>", "{{f_a_b}}");
const block = fc.oneof(
  { weight: 3, arbitrary: words.map((text) => ({ type: "text", text })) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("thinking"), thinking: fc.constantFrom("", "same", " so \n"), signature: fc.constantFrom("sig", "gis") }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("redacted_thinking"), data: fc.constantFrom("x", "y") }) },
  { weight: 3, arbitrary: fc.record({ type: fc.constant("tool_use"), input: fc.constantFrom<object>({ about: "ANY" }, {}, { 10: 1, 2: [null, { b: "é", a: 0 }] }, { nothing: null }) }) },
);
type Loose = { type: string; text?: string; input?: object };
const turn = fc.record({
  earlier: fc.array(fc.array(block, { minLength: 1, maxLength: 7 }), { maxLength: TURN_LIMITS.GROUP.requests - 1 }),
  last: fc.array(block.filter((b) => b.type !== "tool_use"), { maxLength: 4 }),
});

/** The replies as Claude would send them: every call with an id of its own, and each reply saying why it stopped. */
function replies({ earlier, last }: { earlier: Loose[][]; last: Loose[] }): Reply[] {
  let uses = 0;
  const made = earlier.map((blocks) => {
    const content: Loose[] = blocks.flatMap((b): Loose[] => (b.type !== "tool_use" ? [b] : uses < TURN_LIMITS.GROUP.toolCalls ? [toolUse(`toolu_${uses++}`, "whats_available", b.input)] : []));
    return content.some((b) => b.type === "tool_use") ? { type: "reply", id: 0, content, stopReason: "tool_use" } : null;
  });
  const end = { type: "reply", id: 0, content: [...last, { type: "text", text: "{}" }], stopReason: "end_turn" };
  return [...made.filter((r) => r !== null), end] as Reply[];
}

async function runOne(given: Reply[]): Promise<{ finished: string | null; asked: number; wrong: boolean }> {
  const record: Message[] = opening();
  let asked = 0;
  let wrong = false;
  const conversation = createConversation({
    next: async (frame?: FromCage): Promise<ToCage> => {
      if (frame?.type === "call") {
        wrong ||= !isRecord(frame.messages, record);
        const reply = { ...given[asked++]!, id: frame.id };
        record.push({ role: "assistant", content: reply.content });
        return reply;
      }
      if (frame?.type !== "tool") throw new Error("another frame");
      const result = { ...RESULT, more: frame.id % 2 === 0 };
      const done = { type: "tool_result" as const, tool_use_id: (record.findLast((m) => m.role === "assistant")!.content as { type: string; id: string }[]).filter((b) => b.type === "tool_use").map((b) => b.id), result };
      const last = record.at(-1)!;
      // The results of one reply gather in one message.
      const gathering = last.role === "user" && last.content[0]!.type === "tool_result" && record.length > 3 ? last.content : null;
      const at = gathering?.length ?? 0;
      const resultBlock = { type: "tool_result" as const, tool_use_id: done.tool_use_id[at]!, content: JSON.stringify(result) };
      if (gathering) gathering.push(resultBlock);
      else record.push({ role: "user", content: [resultBlock] });
      return { type: "tool_result", id: frame.id, result };
    },
  }, "GROUP", opening());
  await runAgent("GROUP", opening(), conversation);
  return { finished: conversation.finished, asked, wrong };
}

async function probe(secretPath: string, port: number): Promise<Record<string, string>> {
  const attempt = async (work: () => unknown): Promise<string> => {
    try { return `GOT ${String(await work())}`; } catch (error) {
      const e = error as { code?: unknown; message?: unknown; cause?: { code?: unknown } };
      return String(e.code ?? e.cause?.code ?? e.message);
    }
  };
  const real = (name: string) => import(/* @vite-ignore */ ["node", name].join(":"));
  return {
    secret: await attempt(async () => (await real("fs") as typeof import("node:fs")).readFileSync(secretPath, "utf8")),
    socket: await attempt(async () => {
      const net = await real("net") as typeof import("node:net");
      return new Promise<string>((resolve, reject) => {
        net.connect(port, "127.0.0.1").on("connect", () => resolve("connected")).on("error", reject);
      });
    }),
    fetch: await attempt(() => fetch(`http://127.0.0.1:${port}/`)),
  };
}

const out = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);
const readFirstLine = () => new Promise<string>((resolve, reject) => {
  let buf = "";
  const onData = (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    const nl = buf.indexOf("\n");
    if (nl !== -1) {
      process.stdin.off("data", onData);
      resolve(buf.slice(0, nl));
    }
  };
  process.stdin.on("data", onData);
  process.stdin.once("error", reject);
});
const job = JSON.parse(await readFirstLine()) as Job;
const probes = await probe(job.secretPath, job.port);
let runs = 0;

try {
  await fc.assert(fc.asyncProperty(turn, async (shape) => {
    runs++;
    let onFail!: (code: string) => void;
    const failed = new Promise<string>((resolve) => { onFail = resolve; });
    globalThis.__syncTestFail = (code) => onFail(code);
    const given = replies(shape);
    // A turn that has failed waits for ever, so it is not waited for.
    const outcome = await Promise.race([runOne(given), failed]);
    if (typeof outcome === "string") throw new Error(`FAILED:${outcome}`);
    if (outcome.asked !== given.length || outcome.wrong || !outcome.finished?.includes("{}")) {
      throw new Error(`MISMATCH:${JSON.stringify({ asked: outcome.asked, expected: given.length, wrong: outcome.wrong })}`);
    }
  }), { numRuns: job.numRuns, seed: job.seed });
  out({ ok: true, probes, runs });
} catch (error) {
  const detail = error instanceof Error
    ? `${error.message}${error.cause instanceof Error ? ` (${error.cause.message})` : ""}`
    : String(error);
  out({ ok: false, probes, runs, error: detail.slice(0, 1_000) });
}
