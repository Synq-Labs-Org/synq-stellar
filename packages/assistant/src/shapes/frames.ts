/**
 * The lines between the API and the caged process: one process for one question, over its own input and output,
 * one JSON object per line. Everything that comes out of the cage is hostile. The frame for a request to Claude
 * holds only the list of messages: model, output limit, tools, address and headers cannot be said in it.
 */
import { z } from "zod";
import { isPlainData, parseShape, tooDeep } from "./base.ts";
import { cageLimits, type CageLimits } from "./limits.ts";
import { toolResultSchema } from "./tools.ts";
import { TOOL_NAMES, turnKindSchema, type TurnKind } from "./turns.ts";

const toolUseId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
/** Any JSON object; the tool's own input schema judges it when the tool is run. */
const jsonObject = z.record(z.string().max(64), z.json());
/** `citations`, `caller` and `toolset_name` stand on Claude's own reply blocks, which go back unchanged. Only these values. */
const text = z.strictObject({ type: z.literal("text"), text: z.string().min(1).max(100_000), citations: z.null().optional() });
const toolUse = z.strictObject({
  type: z.literal("tool_use"), id: toolUseId, name: z.enum(TOOL_NAMES), input: jsonObject,
  caller: z.strictObject({ type: z.literal("direct") }).optional(), toolset_name: z.null().optional(),
});
/** A string only, so no picture, document or link can be nested in a result. */
const toolResult = z.strictObject({ type: z.literal("tool_result"), tool_use_id: toolUseId, content: z.string().max(100_000), is_error: z.boolean().optional() });
const thinking = z.strictObject({ type: z.literal("thinking"), thinking: z.string().max(100_000), signature: z.string().max(100_000) });
const redacted = z.strictObject({ type: z.literal("redacted_thinking"), data: z.string().max(100_000) });

const userBlock = z.union([text, toolResult]);
const assistantBlock = z.union([text, toolUse, thinking, redacted]);
export const userMessageSchema = z.strictObject({ role: z.literal("user"), content: z.array(userBlock).min(1).max(16) });
export const assistantMessageSchema = z.strictObject({ role: z.literal("assistant"), content: z.array(assistantBlock).min(1).max(32) });
export const messageSchema = z.union([userMessageSchema, assistantMessageSchema]);
export type Message = z.infer<typeof messageSchema>;
export const messagesSchema = z.array(messageSchema).min(1).max(32);

const id = z.int().min(0).max(63);
/** Every value of Anthropic's reply. Tools are run only on `tool_use`. */
export const STOP_REASONS = [
  "end_turn", "tool_use", "max_tokens", "refusal", "stop_sequence", "pause_turn", "model_context_window_exceeded", "schema_enforcement_failed",
] as const;
export const WORKER_FAILURES = ["CRASH", "BAD_REPLY", "LIMIT", "NO_ANSWER"] as const;

/** From the API to the caged process. */
export const toCageSchema = z.union([
  z.strictObject({ type: z.literal("begin"), kind: turnKindSchema, messages: messagesSchema }),
  z.strictObject({ type: z.literal("reply"), id, content: z.array(assistantBlock).max(32), stopReason: z.enum(STOP_REASONS) }),
  z.strictObject({ type: z.literal("tool_result"), id, result: toolResultSchema }),
  z.strictObject({ type: z.literal("stop") }),
]);
export type ToCage = z.infer<typeof toCageSchema>;

/** From the caged process to the API. */
export const fromCageSchema = z.union([
  /** "Call Claude with this list of messages." */
  z.strictObject({ type: z.literal("call"), id, messages: messagesSchema }),
  /** "Run this tool." The name is checked against the turn's list by `parseToolCall`. */
  z.strictObject({ type: z.literal("tool"), id, name: z.string().regex(/^[a-z_]{1,32}$/), input: jsonObject }),
  /** The final answer, judged by the turn kind's answer or understanding schema and then by the check. */
  z.strictObject({ type: z.literal("answer"), answer: jsonObject }),
  z.strictObject({ type: z.literal("failed"), code: z.enum(WORKER_FAILURES) }),
]);
export type FromCage = z.infer<typeof fromCageSchema>;

export const encodeFrame = (frame: ToCage | FromCage): string => `${JSON.stringify(frame)}\n`;

export const CAGE_FAILURES = ["LINE_TOO_LONG", "TOO_MANY_LINES", "TOO_MUCH", "TOO_LONG_RUNNING", "NOT_TEXT", "NOT_A_FRAME", "OUT_OF_ORDER"] as const;
export type CageFailure = (typeof CAGE_FAILURES)[number];
export type CageRead = { readonly ok: true; readonly frames: readonly FromCage[] } | { readonly ok: false; readonly failure: CageFailure };

function readLine(bytes: Uint8Array): FromCage | CageFailure {
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return "NOT_TEXT"; }
  if (tooDeep(source)) return "NOT_A_FRAME";
  let value: unknown;
  try { value = JSON.parse(source); } catch { return "NOT_A_FRAME"; }
  if (!isPlainData(value)) return "NOT_A_FRAME";
  const parsed = parseShape(fromCageSchema, value);
  return parsed.ok ? parsed.value : "NOT_A_FRAME";
}

/**
 * Reads what the caged process writes. Limits are applied to bytes as they arrive, before anything is parsed.
 * One failure ends the reading for good, and frames read in the same piece are dropped: the caller ends the process.
 * The caller also ends it on its own timer (`check`), since a silent process sends nothing to react to.
 */
export function createCageReader(kind: TurnKind, startedAt: number, limits: CageLimits = cageLimits(kind)) {
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let total = 0;
  let lines = 0;
  let failed: CageFailure | null = null;
  let finished = false;
  const ids = new Set<number>();

  const fail = (failure: CageFailure): CageRead => {
    failed = failure;
    pending = [];
    return { ok: false, failure };
  };
  const check = (now: number): CageRead => {
    if (failed !== null) return { ok: false, failure: failed };
    return now - startedAt < limits.timeMs ? { ok: true, frames: [] } : fail("TOO_LONG_RUNNING");
  };

  return {
    check,
    push(chunk: Uint8Array, now: number): CageRead {
      const inTime = check(now);
      if (!inTime.ok) return inTime;
      total += chunk.length;
      if (total > limits.totalBytes) return fail("TOO_MUCH");
      const frames: FromCage[] = [];
      let from = 0;
      while (from < chunk.length) {
        const newline = chunk.indexOf(10, from);
        const piece = chunk.subarray(from, newline === -1 ? chunk.length : newline);
        pendingBytes += piece.length;
        if (pendingBytes > limits.lineBytes) return fail("LINE_TOO_LONG");
        if (newline === -1) { pending.push(piece.slice()); break; }
        from = newline + 1;
        if (++lines > limits.lines) return fail("TOO_MANY_LINES");
        const whole = new Uint8Array(pendingBytes);
        let at = 0;
        for (const p of [...pending, piece]) { whole.set(p, at); at += p.length; }
        pending = [];
        pendingBytes = 0;
        const frame = readLine(whole);
        if (typeof frame === "string") return fail(frame);
        if (finished) return fail("OUT_OF_ORDER");
        if (frame.type === "call" || frame.type === "tool") {
          if (ids.has(frame.id)) return fail("OUT_OF_ORDER");
          ids.add(frame.id);
        } else finished = true;
        frames.push(frame);
      }
      return { ok: true, frames };
    },
  };
}

/** Sorted keys, so two ways of writing the same list compare as equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}
/** True only when the list asked for is exactly this turn's record, in this order. */
export const isRecord = (asked: readonly Message[], record: readonly Message[]): boolean => canonical(asked) === canonical(record);
