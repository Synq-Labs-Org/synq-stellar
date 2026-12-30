/**
 * The one place that speaks to Claude. Address, headers, model, limits, rules and tools are built here; a caller gives
 * only the list of messages. Anthropic may add fields to a reply at any time: those we do not know are dropped here. Nothing that goes wrong leaves here as more than a code: no error object, reply text or
 * header is passed on, so the key cannot travel in one.
 */
import { z } from "zod";
import {
  assistantMessageSchema, NO_LOOKUPS, ROLES, STOP_REASONS, TURN_LIMITS, type Lookups, type Message, type ReasonCode, type ToolPlace, type TurnKind, type Usage,
} from "@sync-stellar/assistant/shapes";
import { answerFormat, rulesFor, toolDefinitions } from "./rules.ts";

export const CLAUDE_URL = "https://api.anthropic.com/v1/messages";
const VERSION = "2026-10-21";
const REPLY_BYTES = 1_000_000;
const REFUSAL_BYTES = 2_000;
const ERROR_PART = /^[a-z0-9_]{1,64}$/;
const FIELD_NAME = /^[a-z0-9_]{1,40}$/;
const MAX_REPORTED_FIELDS = 5;
/** A longer wait than this asked for by a "too many requests" is not waited out. */
const RETRY_WAIT_MS = 5_000;
const SERVER_PAUSE_MS = 1_000;

export interface RequestFor {
  readonly kind: Exclude<TurnKind, "UNDERSTAND">;
  readonly place: ToolPlace;
  readonly messages: readonly Message[];
}
export type Block = Extract<Message, { role: "assistant" }>["content"][number];
export type StopReason = (typeof STOP_REASONS)[number];
/** What the request cost: counted by Anthropic, or nothing, or unknown. */
export type Cost = Usage | "NOTHING" | "UNKNOWN";
export type ClaudeReply =
  | { readonly ok: true; readonly content: Block[]; readonly stopReason: StopReason; readonly cost: Usage }
  /** `retryInMs` is set only when sending once more is allowed, `status` only when Anthropic answered with a refusal, `detail` is a safe code-only label. */
  | { readonly ok: false; readonly code: ReasonCode; readonly cost: Cost; readonly retryInMs: number | null; readonly status?: number; readonly detail?: string };

export interface ClaudeCall {
  /** The request as it will be sent. */
  body(request: RequestFor): string;
  send(body: string, signal: AbortSignal): Promise<ClaudeReply>;
}

/** The network, so that a test can stand in for it. It is always called with the fixed address. */
export type Transport = (url: string, init: RequestInit) => Promise<Response>;

const count = z.int().min(0).max(100_000_000);
/** Read first and loosely: what was used is booked even when the rest of the reply is refused. */
const countsSchema = z.object({
  usage: z.object({
    input_tokens: count, output_tokens: count,
    cache_creation_input_tokens: count.nullish(), cache_read_input_tokens: count.nullish(),
    cache_creation: z.object({ ephemeral_5m_input_tokens: count, ephemeral_1h_input_tokens: count }).nullish(),
  }),
});

const replySchema = z.object({
  id: z.string().max(200),
  type: z.literal("message"),
  role: z.literal("assistant"),
  model: z.literal(ROLES.TALK.model),
  content: z.array(z.unknown()).max(32),
  stop_reason: z.enum(STOP_REASONS),
  stop_sequence: z.string().max(200).nullable(),
  stop_details: z.object({ type: z.string().max(40), category: z.string().max(80).nullish(), explanation: z.string().max(2_000).nullish() }).nullish(),
  container: z.null().optional(),
  diagnostics: z.null().optional(),
  usage: z.object({
    input_tokens: count, output_tokens: count,
    cache_creation_input_tokens: count.nullish(), cache_read_input_tokens: count.nullish(),
    cache_creation: z.object({ ephemeral_5m_input_tokens: count, ephemeral_1h_input_tokens: count }).nullish(),
    inference_geo: z.string().max(80).nullish(),
    output_tokens_details: z.object({ thinking_tokens: count.nullish() }).nullish(),
    server_tool_use: z.null().optional(),
    service_tier: z.string().max(40).nullish(),
    speed: z.string().max(40).nullish(),
  }),
});

function usageOf(value: unknown): Usage | null {
  const parsed = countsSchema.safeParse(value);
  if (!parsed.success) return null;
  const u = parsed.data.usage;
  const fiveMinutes = u.cache_creation?.ephemeral_5m_input_tokens ?? 0;
  const hour = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  return {
    input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite5m: fiveMinutes,
    // Writes not said to be of five minutes are booked at the dearer price of an hour.
    cacheWrite1h: Math.max(hour, (u.cache_creation_input_tokens ?? 0) - fiveMinutes),
  };
}

const blockSchemas = new Map<string, z.ZodType>(
  assistantMessageSchema.shape.content.element.options.map((schema) => [[...schema.shape.type.values][0]!, schema]),
);

function fieldNames(path: readonly PropertyKey[]): string[] {
  const out: string[] = [];
  for (const part of path) {
    if (typeof part !== "string") continue;
    if (!FIELD_NAME.test(part)) break;
    out.push(part);
    // Nothing below a tool call's input may ever be named.
    if (part === "input") break;
  }
  return out;
}

function pushIssues(found: Set<string>, prefix: readonly string[], issues: readonly z.core.$ZodIssue[]): void {
  for (const issue of issues) {
    if (found.size >= MAX_REPORTED_FIELDS) return;
    const path = [...prefix, ...fieldNames(issue.path)];
    if (path.includes("input")) {
      found.add(path.slice(0, path.indexOf("input") + 1).join("."));
      continue;
    }
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        if (found.size >= MAX_REPORTED_FIELDS) return;
        if (FIELD_NAME.test(key)) found.add([...path, key].join("."));
        else if (path.length > 0) found.add(path.join("."));
      }
      continue;
    }
    if (path.length > 0) found.add(path.join("."));
  }
}

function describeReplyFailure(issues: readonly z.core.$ZodIssue[]): string | undefined {
  const found = new Set<string>();
  pushIssues(found, [], issues);
  return found.size > 0 ? [...found].slice(0, MAX_REPORTED_FIELDS).join(" ") : undefined;
}

function describeContentFailure(content: readonly unknown[]): string | undefined {
  if (content.length === 0) return "content";
  const found = new Set<string>();
  for (const block of content) {
    if (found.size >= MAX_REPORTED_FIELDS) break;
    const type = own(block, "type");
    const schema = typeof type === "string" ? blockSchemas.get(type) : undefined;
    if (!schema) {
      found.add(block !== null && typeof block === "object" && !Array.isArray(block) ? "content.type" : "content");
      continue;
    }
    const parsed = schema.safeParse(block);
    if (!parsed.success) pushIssues(found, ["content", type as string], parsed.error.issues);
  }
  return found.size > 0 ? [...found].slice(0, MAX_REPORTED_FIELDS).join(" ") : undefined;
}

const isBlankText = (block: unknown): boolean =>
  own(block, "type") === "text"
  && typeof own(block, "text") === "string"
  && (own(block, "text") as string).trim() === ""
  && Object.keys(block as object).every((k) => k === "type" || k === "text" || (k === "citations" && own(block, "citations") === null));

const lost = (code: ReasonCode, cost: Cost, retryInMs: number | null = null, detail?: string): Extract<ClaudeReply, { ok: false }> =>
  ({ ok: false, code, cost, retryInMs, ...(detail ? { detail } : {}) });

/** The whole reply, or null when it is longer than allowed or cannot be read within `signal`. */
async function readLimited(response: Response, maxBytes = REPLY_BYTES, signal?: AbortSignal): Promise<string | null> {
  if (!response.body) return "";
  if (signal?.aborted) {
    await response.body.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = signal
    ? new Promise<null>((resolve) => {
      onAbort = () => { void reader.cancel().catch(() => {}); resolve(null); };
      signal.addEventListener("abort", onAbort, { once: true });
    })
    : null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = aborted ? await Promise.race([reader.read(), aborted]) : await reader.read();
      if (result === null || signal?.aborted) return null;
      if (result.done) return Buffer.concat(chunks).toString("utf8");
      size += result.value.length;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(result.value);
    }
  } catch {
    return null;
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

const own = (obj: unknown, key: string): unknown =>
  obj !== null && typeof obj === "object" && !Array.isArray(obj) && Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;

async function readRefusalDetail(response: Response, signal: AbortSignal): Promise<string | undefined> {
  const text = await readLimited(response, REFUSAL_BYTES, signal);
  if (!text) return undefined;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  const error = own(value, "error");
  const parts: string[] = [];
  const type = own(error, "type");
  if (typeof type === "string" && ERROR_PART.test(type)) parts.push(type);
  const errorCode = own(own(error, "details"), "error_code");
  if (typeof errorCode === "string" && ERROR_PART.test(errorCode)) parts.push(errorCode);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function readReply(text: string): ClaudeReply {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return lost("MODEL_LOST", "UNKNOWN"); }
  const cost = usageOf(value) ?? "UNKNOWN";
  const parsed = replySchema.safeParse(value);
  if (!parsed.success) return lost("REQUEST_REFUSED", cost, null, describeReplyFailure(parsed.error.issues));
  if (cost === "UNKNOWN") return lost("REQUEST_REFUSED", cost, null, "usage");
  const { content, stop_reason: stopReason } = parsed.data;
  // Only a reply that goes on into the turn has to have blocks we can send back.
  if (stopReason !== "end_turn" && stopReason !== "tool_use") return { ok: true, content: [], stopReason, cost };
  const cleaned = content.filter((block) => !isBlankText(block));
  const message = assistantMessageSchema.safeParse({ role: "assistant", content: cleaned });
  return message.success ? { ok: true, content: message.data.content, stopReason, cost } : lost("REQUEST_REFUSED", cost, null, describeContentFailure(cleaned));
}

/** A refusal by status. Anthropic bills nothing for a request it turns away; for an error of its own that is not known. */
function readRefusal(response: Response): Extract<ClaudeReply, { ok: false }> {
  const { status } = response;
  const noRetry = response.headers.get("x-should-retry")?.trim().toLowerCase() === "false";
  if (status === 429) {
    const after = Number(response.headers.get("retry-after") ?? NaN) * 1000;
    // Without a time to wait it is a spending limit, which waiting a moment does not lift.
    if (!Number.isFinite(after) || after < 0) return lost("MODEL_LIMIT", "NOTHING");
    return lost("MODEL_BUSY", "NOTHING", !noRetry && after <= RETRY_WAIT_MS ? after : null);
  }
  if (status === 529) return lost("MODEL_BUSY", "NOTHING", noRetry ? null : SERVER_PAUSE_MS);
  if (status === 500) return lost("MODEL_BUSY", "UNKNOWN", noRetry ? null : SERVER_PAUSE_MS);
  if (status >= 400 && status < 500) return lost(status === 400 || status === 413 ? "REQUEST_REFUSED" : "MODEL_LIMIT", "NOTHING");
  return lost("MODEL_LOST", "UNKNOWN");
}

/** The key is held here and nowhere else: it is not a property of anything returned. */
export function createClaude(apiKey: string, transport: Transport = fetch, lookups: Lookups = NO_LOOKUPS): ClaudeCall {
  return Object.freeze({
    body: ({ kind, place, messages }: RequestFor) => JSON.stringify({
      model: ROLES.TALK.model,
      max_tokens: TURN_LIMITS[kind].outputTokens,
      cache_control: { type: "ephemeral" },
      system: [{ type: "text", text: rulesFor(lookups), cache_control: { type: "ephemeral" } }],
      tools: toolDefinitions(place, lookups),
      output_config: { effort: "medium", format: answerFormat(kind, lookups) },
      messages,
    }),
    async send(body: string, signal: AbortSignal): Promise<ClaudeReply> {
      try {
        const response = await transport(CLAUDE_URL, {
          method: "POST", redirect: "manual", signal, body,
          headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": VERSION },
        });
        if (response.status !== 200) {
          const refusal = readRefusal(response);
          const detail = await readRefusalDetail(response, signal);
          return { ...refusal, status: response.status, ...(detail ? { detail } : {}) };
        }
        const text = await readLimited(response, REPLY_BYTES, signal);
        return text === null ? lost("MODEL_LOST", "UNKNOWN") : readReply(text);
      } catch {
        // Once the request may have left, nobody can say what it cost. It is not sent again.
        return lost("MODEL_LOST", "UNKNOWN");
      }
    },
  });
}
