/**
 * The built worker with a scripted API on the other side of its lines: in the real cage, or bare where a test has to
 * see the error stream too.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CageError, DEFAULT_LIMITS, openCage, type Cage, type Limits } from "../../../packages/cage/src/index.ts";
import type { Message, TurnKind } from "../../../packages/assistant/src/shapes/index.ts";
import { buildWorker, type BuildOptions } from "../build.ts";

export interface Frame { type: string; id?: number; name?: string; input?: unknown; messages?: Message[]; answer?: unknown; code?: string }
export interface Reply { content: unknown[]; stopReason: string }

export const text = (words: string): Reply => ({ content: [{ type: "text", text: words }], stopReason: "end_turn" });
export const toolUse = (id: string, name = "whats_available", input: object = { about: "ANY" }) =>
  ({ type: "tool_use", id, name, input, caller: { type: "direct" } });
export const uses = (...blocks: unknown[]): Reply => ({ content: blocks, stopReason: "tool_use" });
export const ANSWER = text(`{"outcome":"ANSWER"}`);

export const RESULT = { ok: true as const, facts: [], messages: [], passages: [], people: [], draft: null, more: false };

/** What a turn begins with: the question, and the call our code writes with its result. */
export const opening = (question = "what about the boiler?", context = `{"ok":true,"messages":[]}`): Message[] => [
  { role: "user", content: [{ type: "text", text: question }] },
  { role: "assistant", content: [{ type: "tool_use", id: "toolu_context", name: "context", input: {} }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_context", content: context }] },
];
export const begin = (kind: TurnKind = "GROUP", messages: Message[] = opening()) => JSON.stringify({ type: "begin", kind, messages });

/** What the API does with one line of the worker's: send a line, end the process, or say nothing. */
export type Script = (frame: Frame, line: string) => string | string[] | "kill" | undefined | Promise<string | string[] | "kill" | undefined>;

/** An API that answers each request with the next reply and each tool with a result. */
export function api(replies: Reply[], result: (frame: Frame) => unknown = () => RESULT): Script {
  let next = 0;
  return (frame) => {
    if (frame.type === "call") {
      const reply = replies[next++];
      return reply ? JSON.stringify({ type: "reply", id: frame.id, ...reply }) : "kill";
    }
    if (frame.type === "tool") return JSON.stringify({ type: "tool_result", id: frame.id, result: result(frame) });
    if (frame.type === "answer") return JSON.stringify({ type: "stop" });
    return undefined;
  };
}

export interface Ran {
  /** Every line the worker said, as it said it. */
  readonly lines: string[];
  readonly frames: Frame[];
  /** The cage's code for how the process ended, or "ENDED". */
  readonly ending: string;
}

let cage: Cage | null = null;

export async function inCage(bundle: string, script: Script, first = begin(), limits: Partial<Limits> = {}): Promise<Ran> {
  cage ??= await openCage();
  const lines: string[] = [];
  const frames: Frame[] = [];
  const ending = await cage.run({
    bundle,
    first,
    onLine: async (line) => {
      lines.push(line);
      let frame: Frame = { type: "not a frame" };
      try { frame = JSON.parse(line) as Frame; } catch { /* kept as such */ }
      frames.push(frame);
      const step = await script(frame, line);
      if (step === "kill") return { end: true };
      return step === undefined ? undefined : { send: [step].flat().join("\n") };
    },
  }, { ...DEFAULT_LIMITS, wallMs: 10_000, ...limits }).then(() => "ENDED", (error: unknown) => (error instanceof CageError ? error.code : "OTHER"));
  return { lines, frames, ending };
}

/** Without the cage, so that both streams can be read. `env` is all the process is given. */
export async function bare(bundle: string, script: Script, first = begin(), env: Record<string, string> = {}): Promise<{ out: string; err: string; frames: Frame[] }> {
  const child = spawn(process.execPath, [bundle], { env, stdio: ["pipe", "pipe", "pipe"], timeout: 20_000 });
  let out = "";
  let err = "";
  let rest = "";
  const frames: Frame[] = [];
  const say = (line: string) => child.stdin.write(`${line}\n`);
  child.stdin.on("error", () => {});
  child.stderr.on("data", (chunk) => { err += String(chunk); });
  let busy = Promise.resolve();
  child.stdout.on("data", (chunk) => {
    out += String(chunk);
    const lines = (rest + String(chunk)).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      busy = busy.then(async () => {
        let frame: Frame;
        try { frame = JSON.parse(line) as Frame; } catch { return; }
        frames.push(frame);
        const step = await script(frame, line);
        if (step === "kill") child.kill("SIGKILL");
        else if (step !== undefined) for (const one of [step].flat()) say(one);
      });
    }
  });
  say(first);
  await new Promise<void>((resolve) => child.on("close", () => resolve()));
  await busy;
  return { out, err, frames };
}

/** Builds of the worker in a folder of their own, gone at the end. */
export function builds() {
  const folder = mkdtempSync(path.join(os.tmpdir(), "research-worker-"));
  let made = 0;
  return {
    folder,
    build: async (options: BuildOptions = {}) => (await buildWorker({ outfile: path.join(folder, `worker-${made++}.mjs`), ...options })).outfile,
    remove: () => rmSync(folder, { recursive: true, force: true }),
  };
}
